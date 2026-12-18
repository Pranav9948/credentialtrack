import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { TEST_DB, acquireAssistantQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 14.4: the staff side of the AI assistant, end to end on the real test database as the
 * restricted app role: the real Server Actions, the real permission decision (only the session
 * cookie is replaced by `as(...)`), the service, row-level security and the functions of 0059.
 * All data is invented. The file holds the assistant queue lock, because its approvals are
 * committed and would otherwise be taken by another file's reading job.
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
/**
 * Simulates a fault in the session context: when set, the database session names this
 * organization instead of the caller's. Used ONLY to show that the explicit organization filters of
 * the application still hold on their own (defence in depth). Row-level security is unchanged.
 */
let sessionOrgOverride: string | null = null;
vi.mock("@/server/db/context", async (orig) => {
  const actual = await orig<typeof import("@/server/db/context")>();
  return {
    ...actual,
    withDbContext: ((context, fn, options) =>
      actual.withDbContext(
        sessionOrgOverride ? { ...context, organizationId: sessionOrgOverride } : context,
        fn,
        options,
      )) as typeof actual.withDbContext,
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

const PDF = "application/pdf";
const PNG = "image/png";
const TEXT = "Extracted-sentence-that-must-never-be-shown";
const NO_REVIEW = "Only owners, admins and coordinators can review materials for the assistant.";
const NO_SWITCH = "Only owners and admins can turn the assistant on or off.";
const NOT_FOUND = "Material not found, or no longer available.";

describe.skipIf(!hasTestDatabase)("assistant review (real database)", () => {
  let actions: typeof import("@/app/org/[slug]/assistant-materials/actions");
  let review: typeof import("@/server/assistant/review");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;
  let release: (() => Promise<void>) | undefined;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t144-${run}-${label}`,
    email: `${label}.${run}@t144.example`,
    name: `T144 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coordinator: mk("coordinator"),
    assessor: mk("assessor"),
    learner: mk("learner"),
    disabled: mk("disabled"),
    both: mk("both"), // owner of A and of B
    otherOwner: mk("otherowner"), // owner of B only
    stranger: mk("stranger"),
  };
  type Key = keyof typeof U;
  const org = (label: string) => ({
    id: randomUUID(),
    slug: `t144-${run}-${label}`,
    program: randomUUID(),
    course: randomUUID(),
    module: randomUUID(),
  });
  const A = org("a");
  const B = org("b");
  type Org = typeof A;
  const idle = { status: "idle" as const };

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  /** Fixture changes without the guard triggers. */
  async function force(...statements: [string, unknown[]][]) {
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    try {
      for (const [sql, params] of statements) await q(sql, params);
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }
  const as = (u: Key | null) => {
    currentSession = u
      ? helpers.makeSession({
          user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
        })
      : null;
  };
  const actor = (u: Key, o: Org = A) => ({ user: { id: U[u].id }, org: { id: o.id } });
  const form = (confirmed = true) => {
    const f = new FormData();
    if (confirmed) f.set("confirmed", "yes");
    return f;
  };
  const approve = (id: string, o: Org = A, confirmed = true) =>
    actions.approveMaterialAction(o.slug, id, idle, form(confirmed));
  const reject = (id: string, o: Org = A) => actions.rejectMaterialAction(o.slug, id);
  const withdraw = (id: string, o: Org = A) => actions.withdrawMaterialAction(o.slug, id);
  const turn = (on: boolean, o: Org = A) => actions.setAssistantEnabledAction(o.slug, on);
  const all = { filter: "all" as const, page: 1 };
  const item = async (u: Key, id: string, o: Org = A) =>
    (await review.getReviewPage(actor(u, o), all)).items.find((i) => i.id === id);

  async function material(o: Org, mime = PDF, status = "available") {
    const id = randomUUID();
    const sha = status === "available" || status === "archived" ? "a".repeat(64) : null;
    const rejected = status === "rejected" ? "malformed" : null;
    await force([
      `INSERT INTO materials (id, organization_id, program_id, course_id, module_id, title,
                              file_name, mime_type, size_bytes, storage_key, status, sha256,
                              rejection_reason)
       VALUES ($1,$2,$3,$4,$5,'Guide','guide.pdf',$6,1000,$7,$8,$9,$10)`,
      [id, o.id, o.program, o.course, o.module, mime, `${o.id}/${id}`, status, sha, rejected],
    ]);
    return id;
  }
  /** What the reading job would leave behind. */
  const setState = (id: string, status: "reading" | "ready" | "failed", failure?: string) =>
    force(
      [
        `UPDATE assistant_materials
            SET status = $2, failure_code = $3,
                claim_token = CASE WHEN $2 = 'reading' THEN gen_random_uuid() END,
                claimed_at = CASE WHEN $2 = 'reading' THEN now() END,
                chunk_count = CASE WHEN $2 = 'ready' THEN 1 END,
                finished_at = CASE WHEN $2 <> 'reading' THEN now() END
          WHERE material_id = $1`,
        [id, status, failure ?? null],
      ],
      [
        `INSERT INTO assistant_chunks (organization_id, material_id, position, page, content)
         SELECT organization_id, material_id, 1, 1, $2 FROM assistant_materials
          WHERE material_id = $1 AND status = 'ready'`,
        [id, TEXT],
      ],
    );
  /** The whole assistant state and audit trail of both organizations. */
  async function snapshot() {
    const ids = [[A.id, B.id]];
    const rows = async (sql: string) => (await q(sql, ids)).rows;
    return {
      settings: await rows(
        "SELECT * FROM assistant_settings WHERE organization_id = ANY($1) ORDER BY 1",
      ),
      materials: await rows(
        "SELECT * FROM assistant_materials WHERE organization_id = ANY($1) ORDER BY 1, 2",
      ),
      chunks: await rows(
        "SELECT id FROM assistant_chunks WHERE organization_id = ANY($1) ORDER BY 1",
      ),
      audit: await rows("SELECT id FROM audit_events WHERE organization_id = ANY($1) ORDER BY 1"),
    };
  }
  const audit = async (targetId: string) =>
    (
      await q(
        "SELECT action, actor_user_id AS actor FROM audit_events WHERE target_id = $1 ORDER BY created_at",
        [targetId],
      )
    ).rows;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    release = await acquireAssistantQueueLock();
    actions = await import("@/app/org/[slug]/assistant-materials/actions");
    review = await import("@/server/assistant/review");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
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
    for (const [o, creator] of [
      [A, U.owner.id],
      [B, U.otherOwner.id],
    ] as const) {
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [o.id, o.slug, "T144", creator],
      );
      await force(
        [
          "INSERT INTO programs (id, organization_id, name, status) VALUES ($1,$2,'Program','active')",
          [o.program, o.id],
        ],
        [
          "INSERT INTO courses (id, organization_id, program_id, name, position) VALUES ($1,$2,$3,'Course',1)",
          [o.course, o.id, o.program],
        ],
        [
          "INSERT INTO modules (id, organization_id, course_id, name, position) VALUES ($1,$2,$3,'Module',1)",
          [o.module, o.id, o.course],
        ],
      );
    }
    const add = (o: Org, u: Key, role: string, status = "active") =>
      q("INSERT INTO memberships (organization_id, user_id, role, status) VALUES ($1,$2,$3,$4)", [
        o.id,
        U[u].id,
        role,
        status,
      ]);
    for (const role of ["owner", "admin", "coordinator", "assessor", "learner"] as const) {
      await add(A, role, role);
    }
    await add(A, "disabled", "admin", "disabled");
    await add(A, "both", "owner");
    await add(B, "both", "owner");
    await add(B, "otherOwner", "owner");
  }, 120_000);

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t144-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
    await release?.();
  });

  beforeEach(async () => {
    const ids = [[A.id, B.id]];
    for (const table of ["assistant_materials", "assistant_settings", "materials"]) {
      await q(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, ids);
    }
  });

  // -------------------------------------------------------------------------- the switch
  describe("the switch", () => {
    it("is off until someone turns it on", async () => {
      expect((await review.getReviewPage(actor("owner"), all)).enabled).toBe(false);
      const { rowCount } = await q("SELECT 1 FROM assistant_settings WHERE organization_id = $1", [
        A.id,
      ]);
      expect(rowCount).toBe(0);
    });
    it("approving a material does not turn it on", async () => {
      as("owner");
      expect(await approve(await material(A))).toMatchObject({ status: "success" });
      expect((await review.getReviewPage(actor("owner"), all)).enabled).toBe(false);
    });
    it.each(["owner", "admin"] as const)("%s turns it on and off again", async (u) => {
      as(u);
      expect(await turn(true)).toEqual({ status: "success", message: "The assistant is on." });
      expect((await review.getReviewPage(actor("coordinator"), all)).enabled).toBe(true);
      expect((await review.getReviewPage(actor("otherOwner", B), all)).enabled).toBe(false);
      expect(await turn(false)).toEqual({ status: "success", message: "The assistant is off." });
      expect((await review.getReviewPage(actor("coordinator"), all)).enabled).toBe(false);
      const last = (await audit(A.id)).slice(-2);
      expect(last).toEqual([
        { action: "assistant.enabled", actor: U[u].id },
        { action: "assistant.disabled", actor: U[u].id },
      ]);
    });
    it.each(["coordinator", "assessor", "learner"] as const)(
      "%s cannot turn it on or off",
      async (u) => {
        as("owner");
        await turn(true);
        const before = await snapshot();
        as(u);
        for (const on of [true, false]) {
          expect(await turn(on)).toEqual({ status: "error", message: NO_SWITCH });
          // The same without the first check: PostgreSQL refuses on its own.
          await expect(review.setAssistantEnabled(actor(u), on)).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: NO_SWITCH,
          });
        }
        expect(await snapshot()).toEqual(before);
      },
    );
    it("only exactly `true` from the browser turns it on", async () => {
      as("owner");
      for (const value of ["true", "false", 1, {}, null]) {
        expect(await turn(value as boolean)).toMatchObject({ message: "The assistant is off." });
      }
      expect((await review.getReviewPage(actor("owner"), all)).enabled).toBe(false);
    });
  });

  // ------------------------------------------------------------------------- permissions
  describe("reviewing", () => {
    it("each action asks for its own permission first", async () => {
      // Otherwise a wrong first check would stay hidden behind the refusal of the database.
      const { checkOrgPermission } = await import("@/server/authz/org-access");
      const id = await material(A);
      as("learner");
      for (const [permission, action] of [
        ["assistant:review", () => approve(id)],
        ["assistant:review", () => reject(id)],
        ["assistant:review", () => withdraw(id)],
        ["assistant:switch", () => turn(true)],
      ] as const) {
        vi.mocked(checkOrgPermission).mockClear();
        await action();
        expect(vi.mocked(checkOrgPermission).mock.calls).toEqual([[A.slug, permission]]);
      }
    });
    it.each(["owner", "admin", "coordinator"] as const)(
      "%s approves, withdraws and rejects",
      async (u) => {
        const id = await material(A);
        as(u);
        expect(await item(u, id)).toMatchObject({ approval: null, readable: true });
        expect(await approve(id)).toEqual({
          status: "success",
          message: "Approved. The file will be read before the assistant can use it.",
        });
        expect((await item(u, id))?.approval).toMatchObject({
          status: "queued",
          byName: U[u].name,
          failure: null,
          pieces: null,
        });
        expect(await withdraw(id)).toMatchObject({
          status: "success",
          message: "Approval withdrawn. The text read from the file was deleted.",
        });
        expect((await item(u, id))?.approval).toBeNull();
        expect(await reject(id)).toMatchObject({
          status: "success",
          message:
            "Rejected and recorded in the audit log. The assistant does not use this material.",
        });
        expect((await item(u, id))?.approval).toBeNull();
        expect(await audit(id)).toEqual([
          { action: "assistant.material_approved", actor: U[u].id },
          { action: "assistant.material_withdrawn", actor: U[u].id },
          { action: "assistant.material_rejected", actor: U[u].id },
        ]);
      },
    );
    it.each(["assessor", "learner"] as const)(
      "%s can do nothing and sees nothing, with and without the first check",
      async (u) => {
        const open = await material(A);
        const approved = await material(A);
        as("owner");
        await approve(approved);
        await setState(approved, "ready");
        const before = await snapshot();
        as(u);
        for (const result of [
          await approve(open),
          await reject(open),
          await reject(approved),
          await withdraw(approved),
        ]) {
          expect(result).toEqual({ status: "error", message: NO_REVIEW });
        }
        const me = actor(u);
        for (const attempt of [
          () => review.getReviewPage(me, all),
          () => review.approveForAssistant(me, open, true),
          () => review.rejectForAssistant(me, open),
          () => review.withdrawFromAssistant(me, approved),
        ]) {
          await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN", message: NO_REVIEW });
        }
        expect(await snapshot()).toEqual(before);
      },
    );
    it("signed out: to the sign-in page; a disabled member and a stranger: organization not found", async () => {
      const id = await material(A);
      const before = await snapshot();
      const each = [() => approve(id), () => reject(id), () => withdraw(id), () => turn(true)];
      as(null);
      for (const action of each) {
        await expect(action()).rejects.toThrow(
          `REDIRECT:/auth/login?returnTo=${encodeURIComponent(`/org/${A.slug}/assistant-materials`)}`,
        );
      }
      for (const u of ["disabled", "stranger"] as const) {
        as(u);
        for (const action of each) {
          expect(await action()).toEqual({ status: "error", message: "Organization not found." });
        }
        await expect(review.getReviewPage(actor(u), all)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
      expect(await snapshot()).toEqual(before);
    });
    it("a role that was lost while the page was open no longer counts", async () => {
      const id = await material(A);
      const setRole = (role: string) =>
        force([
          "UPDATE memberships SET role = $3 WHERE organization_id = $1 AND user_id = $2",
          [A.id, U.coordinator.id, role],
        ]);
      as("coordinator");
      await setRole("learner");
      try {
        expect(await approve(id)).toEqual({ status: "error", message: NO_REVIEW });
        await expect(review.approveForAssistant(actor("coordinator"), id, true)).rejects.toThrow(
          NO_REVIEW,
        );
      } finally {
        await setRole("coordinator");
      }
      expect(await approve(id)).toMatchObject({ status: "success" });
    });
    it("a suspended organization: nothing can be read or changed", async () => {
      const id = await material(A);
      const setStatus = (status: string) =>
        force(["UPDATE organizations SET status = $2 WHERE id = $1", [A.id, status]]);
      as("owner");
      const before = await snapshot();
      await setStatus("suspended");
      try {
        for (const result of [await approve(id), await reject(id), await turn(true)]) {
          expect(result).toEqual({ status: "error", message: "This organization is suspended." });
        }
        await expect(review.getReviewPage(actor("owner"), all)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        await expect(review.setAssistantEnabled(actor("owner"), true)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      } finally {
        await setStatus("active");
      }
      expect(await snapshot()).toEqual(before);
    });
  });

  // ----------------------------------------------------------------------- organizations
  describe("two organizations", () => {
    it("the owner of B gets nothing of A, with the address of A or of B", async () => {
      const open = await material(A);
      const approved = await material(A);
      as("owner");
      await approve(approved);
      const before = await snapshot();
      as("otherOwner");
      for (const result of [
        await approve(open),
        await reject(open),
        await withdraw(approved),
        await turn(true),
      ]) {
        expect(result).toEqual({ status: "error", message: "Organization not found." });
      }
      for (const result of [
        await approve(open, B),
        await reject(open, B),
        await reject(approved, B),
        await withdraw(approved, B),
      ]) {
        expect(result).toEqual({ status: "error", message: NOT_FOUND });
      }
      // The ids of A with the identity of B, without the first check.
      await expect(review.getReviewPage(actor("otherOwner", A), all)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect(await snapshot()).toEqual(before);
    });
    it("an owner of both: each page shows and changes only its own organization", async () => {
      const [inA, inB] = [await material(A), await material(B)];
      as("both");
      await approve(inA);
      await approve(inB, B);
      const ids = async (o: Org) =>
        (await review.getReviewPage(actor("both", o), all)).items.map((i) => i.id);
      expect(await ids(A)).toEqual([inA]);
      expect(await ids(B)).toEqual([inB]);

      const before = await snapshot();
      for (const result of [
        await approve(inB),
        await reject(inB),
        await withdraw(inB),
        await withdraw(inA, B),
      ]) {
        expect(result).toEqual({ status: "error", message: NOT_FOUND });
      }
      expect(await snapshot()).toEqual(before);

      await turn(true, B);
      expect((await review.getReviewPage(actor("both", A), all)).enabled).toBe(false);
      expect((await review.getReviewPage(actor("both", B), all)).enabled).toBe(true);
    });
    it("unknown and invalid ids look the same as those of another organization", async () => {
      as("owner");
      for (const id of [randomUUID(), "x", "' OR 1=1 --", ""]) {
        for (const result of [await approve(id), await reject(id), await withdraw(id)]) {
          expect(result).toEqual({ status: "error", message: NOT_FOUND });
        }
      }
    });
    it("a refusal keeps the row and its message on the page (no refresh); a success refreshes", async () => {
      const { refresh } = await import("next/cache");
      const id = await material(A);
      as("coordinator");
      await force(["UPDATE materials SET status = 'archived' WHERE id = $1", [id]]);
      vi.mocked(refresh).mockClear();
      expect(await approve(id)).toEqual({ status: "error", message: NOT_FOUND });
      expect(refresh).not.toHaveBeenCalled();
      const other = await material(A);
      expect(await approve(other)).toMatchObject({ status: "success" });
      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });

  // ------------------------------------------- organization filters of the application
  describe("organization filters: database and application each on their own", () => {
    /** Every statement the app sends about materials while `work` runs, with its values. */
    async function materialQueries(work: () => Promise<unknown>) {
      const seen: { text: string; values: unknown[] }[] = [];
      const original = pg.Client.prototype.query;
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const [first, second] = args as [unknown, unknown];
        const config =
          typeof first === "object" && first !== null ? (first as pg.QueryConfig) : null;
        const text = typeof first === "string" ? first : config?.text;
        const values = (Array.isArray(second) ? second : config?.values) ?? [];
        if (this !== admin && text && /from "materials"/.test(text)) seen.push({ text, values });
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } as never);
      try {
        await work();
      } finally {
        spy.mockRestore();
      }
      return seen;
    }
    /** The statement names the organization itself: "materials"."organization_id" = $n, $n = org. */
    const filtersBy = (q: { text: string; values: unknown[] }, orgId: string) =>
      [...q.text.matchAll(/"materials"\."organization_id" = \$(\d+)/g)].some(
        (m) => q.values[Number(m[1]) - 1] === orgId,
      );

    it("row security alone: with the session of A, the materials of B do not exist", async () => {
      const inB = await material(B);
      const app = new pg.Client({ connectionString: TEST_DB.app });
      await app.connect();
      try {
        await app.query("BEGIN");
        await app.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U.both.id, A.id],
        );
        // No organization filter in this statement: only row security decides.
        const { rows } = await app.query("SELECT id FROM materials WHERE id = $1", [inB]);
        expect(rows).toEqual([]);
        const approvals = await app.query(
          "SELECT material_id FROM assistant_materials WHERE organization_id = $1",
          [B.id],
        );
        expect(approvals.rows).toEqual([]);
      } finally {
        await app.query("ROLLBACK");
        await app.end();
      }
    });
    it("the list filters by the organization itself, even if the session named another one", async () => {
      const [inA, inB] = [await material(A), await material(B)];
      sessionOrgOverride = B.id; // a fault: the caller works in A, the session says B
      try {
        const page = await review.getReviewPage(actor("both", A), all);
        const ids = page.items.map((i) => i.id);
        expect(ids).not.toContain(inB);
        expect(ids).not.toContain(inA); // row security hides A, the filter hides B: nothing
        expect(page.counts).toEqual({ all: 0, open: 0, approved: 0, failed: 0 });
      } finally {
        sessionOrgOverride = null;
      }
    });
    it("every statement about materials names the organization of the caller", async () => {
      const id = await material(A);
      const me = actor("owner");
      const statements = await materialQueries(async () => {
        await review.getReviewPage(me, all);
        await review.getReviewPage(me, { filter: "open", page: 1 });
        expect(await review.withdrawFromAssistant(me, id)).toBe(false); // looks the material up
        expect(await review.rejectForAssistant(me, id)).toBe("recorded"); // the same
      });
      // 2 x (count + list) + 2 lookups.
      expect(statements).toHaveLength(6);
      for (const q of statements) expect(filtersBy(q, A.id), q.text).toBe(true);
    });
  });

  // ------------------------------------------------------------------------------- rules
  describe("rules", () => {
    it("approving needs the confirmation", async () => {
      const id = await material(A);
      as("owner");
      expect(await approve(id, A, false)).toEqual({
        status: "error",
        message:
          "Please confirm that the material contains no personal, patient or confidential data.",
      });
      expect((await item("owner", id))?.approval).toBeNull();
    });
    it("files the assistant cannot read are listed but not approvable", async () => {
      const id = await material(A, PNG);
      as("owner");
      expect(await item("owner", id)).toMatchObject({ readable: false, approval: null });
      expect(await approve(id)).toEqual({
        status: "error",
        message: "The assistant can read PDF, Word and PowerPoint files only.",
      });
    });
    it("unfinished, rejected and archived uploads are not listed and not approvable", async () => {
      as("owner");
      for (const status of ["pending_upload", "processing", "rejected", "archived"]) {
        const id = await material(A, PDF, status);
        expect(await item("owner", id), status).toBeUndefined();
        expect(await approve(id), status).toEqual({ status: "error", message: NOT_FOUND });
      }
    });
    it("an approved material that is archived later stays listed, so it can be withdrawn", async () => {
      const id = await material(A);
      as("owner");
      await approve(id);
      await force(["UPDATE materials SET status = 'archived' WHERE id = $1", [id]]);
      expect(await item("owner", id)).toMatchObject({ notInUse: "material_archived" });
      expect(await withdraw(id)).toMatchObject({ status: "success" });
      expect(await item("owner", id)).toBeUndefined();
    });
    it.each(["programs", "courses", "modules"] as const)(
      "says that a material is not in use when its part of %s is archived",
      async (table) => {
        const id = await material(A);
        const target = { programs: A.program, courses: A.course, modules: A.module }[table];
        const set = (status: string) =>
          force([`UPDATE ${table} SET status = $2 WHERE id = $1`, [target, status]]);
        expect((await item("owner", id))?.notInUse).toBeNull();
        await set("archived");
        try {
          expect((await item("owner", id))?.notInUse).toBe("training_archived");
        } finally {
          await set("active");
        }
      },
    );
    it("withdrawing deletes the text; doing it twice changes nothing", async () => {
      const id = await material(A);
      as("coordinator");
      await approve(id);
      await setState(id, "ready");
      expect((await snapshot()).chunks).toHaveLength(1);
      expect(await withdraw(id)).toMatchObject({ status: "success" });
      const after = await snapshot();
      expect(after).toMatchObject({ chunks: [], materials: [] });
      expect(await withdraw(id)).toEqual({
        status: "success",
        message: "This material was not approved any more. Nothing was changed.",
      });
      expect(await snapshot()).toEqual(after);
    });
    it("rejecting takes back an approval a colleague gave in the meantime", async () => {
      const id = await material(A);
      as("admin");
      await approve(id);
      as("coordinator");
      expect(await reject(id)).toEqual({
        status: "success",
        message: "Rejected. A colleague had approved this material; the approval was withdrawn.",
      });
      expect((await item("admin", id))?.approval).toBeNull();
    });
    it("two people approve at the same moment: one approval, one audit entry", async () => {
      const id = await material(A);
      const states = await Promise.all([
        review.approveForAssistant(actor("owner"), id, true),
        review.approveForAssistant(actor("admin"), id, true),
      ]);
      expect(states).toEqual(["queued", "queued"]);
      expect(await audit(id)).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------------------- state
  describe("what the page shows", () => {
    it("the state of the reading, with the error code", async () => {
      const id = await material(A);
      as("owner");
      await approve(id);
      await setState(id, "reading");
      expect((await item("owner", id))?.approval?.status).toBe("reading");
      await setState(id, "failed", "no_text");
      expect((await item("owner", id))?.approval).toMatchObject({
        status: "failed",
        failure: "no_text",
      });
      // Approving again starts the reading again.
      expect(await approve(id)).toMatchObject({ status: "success" });
      expect((await item("owner", id))?.approval).toMatchObject({
        status: "queued",
        failure: null,
      });
      await setState(id, "ready");
      expect((await item("owner", id))?.approval).toMatchObject({ status: "ready", pieces: 1 });
      expect(await approve(id)).toMatchObject({
        message: "This material is already approved and ready.",
      });
    });
    it("never the text that was read: not in the page data, not in an answer of an action", async () => {
      const id = await material(A);
      as("owner");
      await approve(id);
      await setState(id, "ready");
      expect((await snapshot()).chunks).toHaveLength(1);
      for (const u of ["owner", "admin", "coordinator"] as const) {
        as(u);
        const seen = [await review.getReviewPage(actor(u), all), await approve(id)];
        expect(JSON.stringify(seen), u).not.toContain(TEXT);
      }
      // And the app's database role could not read it, even if a page asked.
      const app = new pg.Client({ connectionString: TEST_DB.app });
      await app.connect();
      try {
        await app.query(
          "SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)",
          [U.owner.id, A.id],
        );
        await expect(app.query("SELECT content FROM assistant_chunks")).rejects.toMatchObject({
          code: "42501",
        });
      } finally {
        await app.end();
      }
    });
    it("no internal values: the job token and the number of attempts stay in the database", async () => {
      const id = await material(A);
      as("owner");
      await approve(id);
      await setState(id, "reading");
      const { rows } = await q(
        "SELECT claim_token FROM assistant_materials WHERE material_id = $1",
        [id],
      );
      const page = JSON.stringify(await review.getReviewPage(actor("owner"), all));
      expect(page).not.toContain(rows[0].claim_token);
      expect(page).not.toMatch(/claim|attempt|storage/i);
    });
    it("counts and filters", async () => {
      const open = await material(A);
      const image = await material(A, PNG);
      const failed = await material(A);
      const ready = await material(A);
      as("owner");
      await approve(failed);
      await approve(ready);
      await setState(failed, "failed", "encrypted");
      await setState(ready, "ready");
      const show = async (filter: "all" | "open" | "approved" | "failed") => {
        const page = await review.getReviewPage(actor("owner"), { filter, page: 1 });
        expect(page.counts).toEqual({ all: 4, open: 1, approved: 2, failed: 1 });
        return page.items.map((i) => i.id).sort();
      };
      expect(await show("all")).toEqual([open, image, failed, ready].sort());
      expect(await show("open")).toEqual([open]);
      expect(await show("approved")).toEqual([failed, ready].sort());
      expect(await show("failed")).toEqual([failed]);
    });
    it("pages: 50 at a time, each material once, and a page after the last is the last", async () => {
      await force([
        `INSERT INTO materials (id, organization_id, program_id, course_id, title, file_name,
                                mime_type, size_bytes, storage_key, status, sha256)
         SELECT id, $1::uuid, $2, $3, 'Guide', 'guide.pdf', $4, 1000, $1::text || '/' || id, 'available', $5
           FROM (SELECT gen_random_uuid() AS id FROM generate_series(1, 51)) n`,
        [A.id, A.program, A.course, PDF, "a".repeat(64)],
      ]);
      const get = (page: number) =>
        review.getReviewPage(actor("owner"), { filter: "all" as const, page });
      const [first, second, beyond] = [await get(1), await get(2), await get(999)];
      expect([first.items.length, second.items.length, first.pages]).toEqual([50, 1, 2]);
      expect(new Set([...first.items, ...second.items].map((i) => i.id)).size).toBe(51);
      expect(beyond).toEqual(second);
    });
  });
});
