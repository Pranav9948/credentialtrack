import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 9.6 materials UI against the real test database (restricted app role, RLS): the two
 * list loaders and the edit/archive Server Actions with the real permission decision (only the
 * session lookup is replaced, as in training-ui.test.ts).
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
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));

describe.skipIf(!hasTestDatabase)("materials UI: loaders and actions (real database)", () => {
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let svc: typeof import("@/server/training/materials");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t96-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T96 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    active: mk("active"),
    withdrawn: mk("withdrawn"),
    other: mk("other"),
  };
  type Who = keyof typeof U;
  const A = { id: randomUUID(), slug: `t96-${run}-a` };
  const [P, P2, C1, C2, K, K2] = Array.from({ length: 6 }, () => randomUUID());
  const M: Record<string, string> = {};
  const idle = { status: "idle" as const };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: A.id } });
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };

  async function fixture(name: string, status: string, program = P, course = C1) {
    const { rows } = await q(
      `INSERT INTO materials (organization_id, program_id, course_id, title, file_name, mime_type, size_bytes, storage_key)
       VALUES ($1, $2, $3, $4, 'guide.pdf', 'application/pdf', 100, 'x') RETURNING id`,
      [A.id, program, course, `Material ${name}`],
    );
    const id = rows[0].id as string;
    if (status === "rejected") {
      await q(
        "UPDATE materials SET status = 'rejected', rejection_reason = 'abandoned' WHERE id = $1",
        [id],
      );
    } else if (status !== "pending_upload") {
      await q("UPDATE materials SET status = 'processing' WHERE id = $1", [id]);
      if (status !== "processing") {
        await q(
          "UPDATE materials SET status = 'available', sha256 = repeat('a', 64) WHERE id = $1",
          [id],
        );
        if (status === "archived")
          await q("UPDATE materials SET status = 'archived' WHERE id = $1", [id]);
      }
    }
    M[name] = id;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    actions = await import("@/app/org/[slug]/_training/actions");
    svc = await import("@/server/training/materials");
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
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T96',$3)",
      [A.id, A.slug, U.owner.id],
    );
    for (const [u, role] of [
      ["owner", "owner"],
      ["coord", "coordinator"],
      ["assessor", "assessor"],
      ["active", "learner"],
      ["withdrawn", "learner"],
      ["other", "learner"],
    ] as const) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        A.id,
        U[u].id,
        role,
      ]);
    }
    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1,$3,'Nursing basics'), ($2,$3,'Pharmacy')",
      [P, P2, A.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position) VALUES ($1,$3,$4,'C1',0), ($2,$3,$5,'C2',0)`,
      [C1, C2, A.id, P, P2],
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
    await q("INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)", [
      A.id,
      K,
      U.active.id,
    ]);
    const gone = await q(
      "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
      [A.id, K, U.withdrawn.id],
    );
    await q("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [gone.rows[0].id]);
    await q("INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)", [
      A.id,
      K2,
      U.other.id,
    ]);
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    await fixture("available", "available");
    await fixture("pending", "pending_upload");
    await fixture("processing", "processing");
    await fixture("rejected", "rejected");
    await fixture("archived", "archived");
    await fixture("toEdit", "available");
    await fixture("toArchive", "available");
    await fixture("pharmacy", "available", P2, C2);
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = $1", [A.id]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t96-${run}-%`]);
    await admin.end();
    await client.closeDb();
  });

  describe("listCourseMaterials (staff)", () => {
    it("every status of THIS course, newest first, without a storage key or link", async () => {
      const list = await svc.listCourseMaterials(actor("assessor"), C1);
      expect(list.map((m) => m.id).sort()).toEqual(
        ["available", "pending", "processing", "rejected", "archived", "toEdit", "toArchive"]
          .map((n) => M[n])
          .sort(),
      );
      expect(list.map((m) => m.createdAt.getTime())).toEqual(
        [...list.map((m) => m.createdAt.getTime())].sort((a, b) => b - a),
      );
      for (const m of list) {
        expect(Object.keys(m)).not.toContain("storageKey");
        expect(JSON.stringify(m)).not.toMatch(/https?:|api\/files/);
      }
    });
  });

  describe("listMyMaterials (learners)", () => {
    it("an active learner sees only AVAILABLE materials of their program, with its name", async () => {
      const list = await svc.listMyMaterials(actor("active"));
      expect(list.map((m) => m.id).sort()).toEqual([M.available, M.toEdit, M.toArchive].sort());
      expect(new Set(list.map((m) => m.programName))).toEqual(new Set(["Nursing basics"]));
      expect(Object.keys(list[0]).sort()).toEqual(
        [
          "description",
          "fileName",
          "id",
          "mimeType",
          "programId",
          "programName",
          "sizeBytes",
          "title",
          "updatedAt",
        ].sort(),
      );
    });

    it("withdrawn: nothing; another program's learner: only that program", async () => {
      expect(await svc.listMyMaterials(actor("withdrawn"))).toEqual([]);
      expect((await svc.listMyMaterials(actor("other"))).map((m) => m.id)).toEqual([M.pharmacy]);
    });
  });

  describe("edit and archive actions", () => {
    it("a coordinator edits title and description", async () => {
      as("coord");
      const fd = new FormData();
      fd.set("title", "Hand hygiene guide");
      fd.set("description", "Read before week 1");
      const result = await actions.updateMaterialAction(A.slug, M.toEdit, idle, fd);
      expect(result).toMatchObject({ status: "success", message: "Material saved." });
      const { rows } = await q("SELECT title, description FROM materials WHERE id = $1", [
        M.toEdit,
      ]);
      expect(rows[0]).toEqual({ title: "Hand hygiene guide", description: "Read before week 1" });
    });

    it("validation, processing and permissions are reported clearly", async () => {
      as("coord");
      const empty = new FormData();
      empty.set("title", "  ");
      expect(await actions.updateMaterialAction(A.slug, M.toEdit, idle, empty)).toMatchObject({
        status: "error",
        fieldErrors: { title: "Please enter a title." },
      });
      const fd = new FormData();
      fd.set("title", "x");
      expect(await actions.updateMaterialAction(A.slug, M.processing, idle, fd)).toMatchObject({
        status: "error",
        message: "The file is being checked. Please try again in a moment.",
      });
      for (const u of ["assessor", "active"] as const) {
        as(u);
        expect(await actions.updateMaterialAction(A.slug, M.toEdit, idle, fd)).toMatchObject({
          status: "error",
          message: "You do not have permission to manage materials.",
        });
        expect(await actions.archiveMaterialAction(A.slug, M.toArchive)).toMatchObject({
          status: "error",
          message: "You do not have permission to manage materials.",
        });
      }
      as("coord");
      expect(await actions.updateMaterialAction(A.slug, "not-a-uuid", idle, fd)).toMatchObject({
        status: "error",
        message: "Invalid request.",
      });
    });

    it("archive: available -> archived (hidden from learners); pending refused", async () => {
      as("owner");
      expect(await actions.archiveMaterialAction(A.slug, M.toArchive)).toMatchObject({
        status: "success",
      });
      expect(
        (await q("SELECT status FROM materials WHERE id = $1", [M.toArchive])).rows[0].status,
      ).toBe("archived");
      expect((await svc.listMyMaterials(actor("active"))).map((m) => m.id)).not.toContain(
        M.toArchive,
      );
      expect(await actions.archiveMaterialAction(A.slug, M.pending)).toMatchObject({
        status: "error",
        message: "Only available materials can be archived.",
      });
    });
  });
});
