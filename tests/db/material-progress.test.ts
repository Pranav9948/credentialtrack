import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import type { FileStorage } from "@/server/storage/file-storage";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 12.11 material progress (drizzle/0041) against the real test database (restricted app
 * role, RLS): app.my_materials order and visibility, completion by opening a file, videos only
 * when watched, per-learner isolation, staff/withdrawn/other learners record nothing, and the
 * video Server Action with the real permission decision (only the session lookup is replaced).
 */
let currentSession: Session | null = null;
vi.mock("@/server/authz/org-access", async (orig) => {
  const actual = await orig<typeof import("@/server/authz/org-access")>();
  return {
    ...actual,
    checkOrgPermission: vi.fn(
      (slug: string, permission: Parameters<typeof actual.evaluateOrgAccess>[2]) =>
        actual.evaluateOrgAccess(currentSession, slug, permission),
    ),
  };
});
vi.mock("next/cache", () => ({ refresh: vi.fn() }));

/** Never touches real storage: openMaterial only needs a link back. */
const fakeStorage = {
  createDownloadLink: async () => ({ url: "/fake-link", expiresAt: new Date(Date.now() + 60_000) }),
} as unknown as FileStorage;

describe.skipIf(!hasTestDatabase)("material progress (real database)", () => {
  let svc: typeof import("@/server/training/material-progress");
  let access: typeof import("@/server/training/material-access");
  let videoAction: typeof import("@/app/org/[slug]/my-training/material-actions");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t1211-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T1211 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    learner: mk("learner"),
    peer: mk("peer"),
    withdrawn: mk("withdrawn"),
    other: mk("other"),
  };
  type Who = keyof typeof U;
  const A = { id: randomUUID(), slug: `t1211-${run}-a` };
  const [P, P2, C0, C1, C2, MOD, K, K2] = Array.from({ length: 8 }, () => randomUUID());
  const M: Record<string, string> = {};
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: A.id } });
  const role = (u: Who) => (u === "owner" ? "owner" : u === "coord" ? "coordinator" : "learner");
  const opener = (u: Who) => ({ ...actor(u), role: role(u) as "learner" });
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  const progressRows = async (u: Who) =>
    (await q("SELECT * FROM material_progress WHERE user_id = $1", [U[u].id])).rows;

  async function material(
    name: string,
    o: { program?: string; course: string; module?: string; video?: boolean; status?: string },
  ) {
    const { rows } = await q(
      `INSERT INTO materials (organization_id, program_id, course_id, module_id, title, file_name, mime_type, size_bytes, storage_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 100, 'x') RETURNING id`,
      [
        A.id,
        o.program ?? P,
        o.course,
        o.module ?? null,
        `Material ${name}`,
        o.video ? "clip.mp4" : "guide.pdf",
        o.video ? "video/mp4" : "application/pdf",
      ],
    );
    const id = rows[0].id as string;
    await q("UPDATE materials SET status = 'processing' WHERE id = $1", [id]);
    await q("UPDATE materials SET status = 'available', sha256 = repeat('a', 64) WHERE id = $1", [
      id,
    ]);
    if (o.status === "archived")
      await q("UPDATE materials SET status = 'archived' WHERE id = $1", [id]);
    M[name] = id;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/material-progress");
    access = await import("@/server/training/material-access");
    videoAction = await import("@/app/org/[slug]/my-training/material-actions");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T1211',$3)",
      [A.id, A.slug, U.owner.id],
    );
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        A.id,
        U[u].id,
        role(u),
      ]);
    }
    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1,$3,'Nursing basics'), ($2,$3,'Pharmacy')",
      [P, P2, A.id],
    );
    // C1 is created first but placed second: the order must follow position, not creation.
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position) VALUES
         ($1,$4,$5,'Second course',1), ($2,$4,$5,'First course',0), ($3,$4,$6,'Pharmacy course',0)`,
      [C1, C0, C2, A.id, P, P2],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position) VALUES ($1,$2,$3,'Module A',0)`,
      [MOD, A.id, C1],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$3,$4,'K','2026-11-01','2027-03-01','active'), ($2,$3,$5,'K2','2026-11-01','2027-03-01','active')`,
      [K, K2, A.id, P, P2],
    );
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const u of ["learner", "peer", "withdrawn"] as const) {
      await q("INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)", [
        A.id,
        K,
        U[u].id,
      ]);
    }
    await q(
      "UPDATE enrollments SET status = 'withdrawn' WHERE organization_id = $1 AND user_id = $2",
      [A.id, U.withdrawn.id],
    );
    await q("INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)", [
      A.id,
      K2,
      U.other.id,
    ]);
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    // Created in "wrong" order on purpose.
    await material("moduleVideo", { course: C1, module: MOD, video: true });
    await material("secondCourseFile", { course: C1 });
    await material("firstCourseFile", { course: C0 });
    await material("archived", { course: C0, status: "archived" });
    await material("pharmacy", { program: P2, course: C2 });
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = $1", [A.id]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t1211-${run}-%`]);
    await admin.end();
    await client.closeDb();
  });

  it("the app role has no privileges on material_progress (forced RLS, functions only)", async () => {
    const { rows } = await q(
      `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
              has_table_privilege('credentialtrack_app', 'public.material_progress', 'SELECT') AS s,
              has_table_privilege('credentialtrack_app', 'public.material_progress', 'INSERT') AS i,
              has_table_privilege('credentialtrack_app', 'public.material_progress', 'UPDATE') AS u,
              has_table_privilege('credentialtrack_app', 'public.material_progress', 'DELETE') AS d
         FROM pg_class c WHERE c.oid = 'public.material_progress'::regclass`,
    );
    expect(rows[0]).toEqual({ rls: true, forced: true, s: false, i: false, u: false, d: false });
  });

  it("lists only openable materials, in course position then module order, not started", async () => {
    const list = await svc.listMyCourseMaterials(actor("learner"));
    expect(list.map((m) => m.id)).toEqual([
      M.firstCourseFile,
      M.secondCourseFile, // course material without a module comes before its modules
      M.moduleVideo,
    ]);
    expect(list[0]).toMatchObject({
      programName: "Nursing basics",
      courseName: "First course",
      coursePosition: 0,
      moduleId: null,
      firstOpenedAt: null,
      completedAt: null,
    });
    expect(list[2]).toMatchObject({ moduleName: "Module A", mimeType: "video/mp4" });
    expect(JSON.stringify(list)).not.toMatch(/storage|https?:/);
  });

  it('opening a file only starts it; "Mark as done" completes it, and only after opening', async () => {
    // Not opened yet: "Mark as done" is refused (nothing recorded).
    expect(await svc.markFileDone(actor("learner"), M.firstCourseFile)).toBe(false);
    expect(await progressRows("learner")).toEqual([]);

    const opened = await access.openMaterial(opener("learner"), M.firstCourseFile, fakeStorage);
    expect(opened.ok).toBe(true);
    let first = (await svc.listMyCourseMaterials(actor("learner"))).find(
      (m) => m.id === M.firstCourseFile,
    )!;
    expect(first.firstOpenedAt).toBeInstanceOf(Date);
    expect(first.completedAt).toBeNull(); // opening alone never completes a file
    expect(svc.materialState(first)).toBe("started");

    expect(await svc.markFileDone(actor("learner"), M.firstCourseFile)).toBe(true);
    first = (await svc.listMyCourseMaterials(actor("learner"))).find(
      (m) => m.id === M.firstCourseFile,
    )!;
    expect(first.completedAt).toBeInstanceOf(Date);

    // Opening or marking again keeps the first completion.
    await access.openMaterial(opener("learner"), M.firstCourseFile, fakeStorage);
    expect(await svc.markFileDone(actor("learner"), M.firstCourseFile)).toBe(true);
    const again = (await svc.listMyCourseMaterials(actor("learner"))).find(
      (m) => m.id === M.firstCourseFile,
    )!;
    expect(again.completedAt?.getTime()).toBe(first.completedAt?.getTime());
  });

  it('"Mark as done" never completes a video (it must be watched to the end)', async () => {
    expect(await svc.markFileDone(actor("learner"), M.moduleVideo)).toBe(false);
    const video = (await svc.listMyCourseMaterials(actor("learner"))).find(
      (m) => m.id === M.moduleVideo,
    )!;
    expect(video.completedAt).toBeNull();
  });

  it("a video is only started when opened, and completed when watched to the end", async () => {
    await access.openMaterial(opener("learner"), M.moduleVideo, fakeStorage, { mode: "watch" });
    let video = (await svc.listMyCourseMaterials(actor("learner"))).find(
      (m) => m.id === M.moduleVideo,
    )!;
    expect(video.firstOpenedAt).toBeInstanceOf(Date);
    expect(video.completedAt).toBeNull();
    expect(svc.materialState(video)).toBe("started");

    // Downloading the video does not complete it either.
    await access.openMaterial(opener("learner"), M.moduleVideo, fakeStorage);
    video = (await svc.listMyCourseMaterials(actor("learner"))).find(
      (m) => m.id === M.moduleVideo,
    )!;
    expect(video.completedAt).toBeNull();

    expect(await svc.markVideoWatched(actor("learner"), M.moduleVideo)).toBe(true);
    video = (await svc.listMyCourseMaterials(actor("learner"))).find(
      (m) => m.id === M.moduleVideo,
    )!;
    expect(svc.materialState(video)).toBe("completed");
  });

  it("progress is per learner: a classmate sees none of it", async () => {
    const peer = await svc.listMyCourseMaterials(actor("peer"));
    expect(peer.map((m) => m.id)).toEqual([M.firstCourseFile, M.secondCourseFile, M.moduleVideo]);
    expect(peer.every((m) => m.firstOpenedAt === null && m.completedAt === null)).toBe(true);
  });

  it("other programs, withdrawn learners and staff get no rows and record nothing", async () => {
    expect((await svc.listMyCourseMaterials(actor("other"))).map((m) => m.id)).toEqual([
      M.pharmacy,
    ]);
    expect(await svc.markVideoWatched(actor("other"), M.moduleVideo)).toBe(false);
    expect(await svc.markFileDone(actor("other"), M.firstCourseFile)).toBe(false);
    expect(await progressRows("other")).toEqual([]);

    expect(await svc.listMyCourseMaterials(actor("withdrawn"))).toEqual([]);
    expect(await svc.markVideoWatched(actor("withdrawn"), M.moduleVideo)).toBe(false);
    expect(await progressRows("withdrawn")).toEqual([]);

    expect(await svc.listMyCourseMaterials(actor("coord"))).toEqual([]);
    const staffOpen = await access.openMaterial(
      { ...actor("coord"), role: "coordinator" },
      M.firstCourseFile,
      fakeStorage,
    );
    expect(staffOpen.ok).toBe(true);
    expect(await progressRows("coord")).toEqual([]);
  });

  it("archived materials are not listed and cannot be recorded", async () => {
    expect(await svc.markVideoWatched(actor("peer"), M.archived)).toBe(false);
    expect(await progressRows("peer")).toEqual([]);
  });

  it("rejects unknown events", async () => {
    await expect(
      q("SELECT app.record_material_progress($1, $2, 'skipped')", [A.id, M.firstCourseFile]),
    ).rejects.toMatchObject({ code: "22023" });
  });

  describe("markFileDoneAction", () => {
    it("marks only the caller's own opened file and refuses bad ids, staff and no session", async () => {
      as("peer");
      expect(await videoAction.markFileDoneAction(A.slug, "not-a-uuid")).toEqual({
        completed: false,
      });
      // The peer never opened this file.
      expect(await videoAction.markFileDoneAction(A.slug, M.secondCourseFile)).toEqual({
        completed: false,
      });
      await access.openMaterial(opener("peer"), M.secondCourseFile, fakeStorage);
      expect(await videoAction.markFileDoneAction(A.slug, M.secondCourseFile)).toEqual({
        completed: true,
      });
      as("coord");
      expect(await videoAction.markFileDoneAction(A.slug, M.secondCourseFile)).toEqual({
        completed: false,
      });
      expect(await progressRows("coord")).toEqual([]);
      currentSession = null;
      expect(await videoAction.markFileDoneAction(A.slug, M.secondCourseFile)).toEqual({
        completed: false,
      });
    });
  });

  describe("markVideoWatchedAction", () => {
    it("marks the caller's own video and refuses bad ids or other people", async () => {
      as("peer");
      expect(await videoAction.markVideoWatchedAction(A.slug, "not-a-uuid")).toEqual({
        completed: false,
      });
      expect(await videoAction.markVideoWatchedAction(A.slug, M.moduleVideo)).toEqual({
        completed: true,
      });
      as("coord");
      expect(await videoAction.markVideoWatchedAction(A.slug, M.moduleVideo)).toEqual({
        completed: false,
      });
      expect(await progressRows("coord")).toEqual([]);
      currentSession = null;
      expect(await videoAction.markVideoWatchedAction(A.slug, M.moduleVideo)).toEqual({
        completed: false,
      });
    });
  });
});
