import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import type { OrgAccess } from "@/server/authz/org-access";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 10.5: revoking an approval (drizzle/0022_revoke_hour_approvals.sql) - who may revoke, the
 * required reason, approved-only, history kept, totals and progress, live-progress revision, audit
 * without the reason, direct-update bypass attempts, API and Server Action. Real test database,
 * restricted app role.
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

describe.skipIf(!hasTestDatabase)("revoking hour approvals (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let svc: typeof import("@/server/training/hours");
  let views: typeof import("@/server/training/views");
  let progress: typeof import("@/server/training/progress");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let routes: Record<string, Record<string, Handler>>;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t105-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T105 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    trainer: mk("trainer"), // assessor, active trainer of K
    l1: mk("l1"),
    ownerB: mk("ownerb"), // owner of ANOTHER organization
  };
  type Who = keyof typeof U;
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  const ROLE: Record<Who, Role> = {
    owner: "owner",
    admin: "admin",
    coord: "coordinator",
    trainer: "assessor",
    l1: "learner",
    ownerB: "owner",
  };
  const A = { id: randomUUID(), slug: `t105-${run}-a` };
  const B = { id: randomUUID(), slug: `t105-${run}-b` };
  const [P, K] = [randomUUID(), randomUUID()];
  let ENR = "";
  const today = new Date().toISOString().slice(0, 10);
  const idle = { status: "idle" as const };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const orgOf = (u: Who) => (u === "ownerB" ? B : A);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: orgOf(u).id } });
  const access = (u: Who) =>
    ({
      user: { id: U[u].id, sub: U[u].sub, email: U[u].email, name: U[u].name },
      org: { id: orgOf(u).id, slug: orgOf(u).slug, name: "T105" },
      role: ROLE[u],
    }) as unknown as OrgAccess;
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  const revokeSql = "SELECT app.hours_revoke_approval($1, $2, $3) AS id";
  const NOT_MANAGER = "Only coordinators, admins and owners can revoke approvals";
  const NOT_APPROVED = "Only approved hour entries can be revoked";
  const NO_REASON = "A reason is required to revoke an approval";

  async function asApp<T>(u: Who, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U[u].id, orgOf(u).id],
      );
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  /** Superuser (no grants, no RLS) with the app context set: only the guard and CHECKs remain. */
  async function asSuper<T>(u: Who, fn: (db: pg.PoolClient) => Promise<T>) {
    await q("BEGIN");
    try {
      await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
        U[u].id,
        orgOf(u).id,
      ]);
      return await fn(admin as unknown as pg.PoolClient);
    } finally {
      await q("ROLLBACK");
    }
  }
  async function api(method: string, u: Who, params: Record<string, string>, body?: unknown) {
    const c = await helpers.sessionCookie(
      helpers.makeSession({
        user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
      }),
    );
    const headers = new Headers({ cookie: `ct_session=${c.ct_session}` });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new NextRequest("http://localhost:3000/api/v1/x", {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await routes.revoke[method](req, {
      params: Promise.resolve({ slug: orgOf(u).slug, ...params }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  }
  const logged = async (minutes = 30, description = "Shift") =>
    svc.logHours(actor("l1"), ENR, { activityDate: today, minutes, description });
  const approved = async (minutes = 30, description = "Shift") => {
    const e = await logged(minutes, description);
    return svc.reviewHours(actor("trainer"), e.id, "approved", "Looks right");
  };
  const row = async (id: string) =>
    (await q("SELECT * FROM hour_entries WHERE id = $1", [id])).rows[0];
  const revision = async () =>
    Number(
      (
        await q(
          "SELECT COALESCE(max(revision), 0) AS r FROM cohort_progress_revisions WHERE cohort_id = $1",
          [K],
        )
      ).rows[0].r,
    );
  const revokeAudits = async (id: string) =>
    (
      await q(
        "SELECT actor_user_id, organization_id, target_type, details FROM audit_events WHERE target_id = $1 AND action = 'hours.approval_revoked'",
        [id],
      )
    ).rows;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/hours");
    views = await import("@/server/training/views");
    progress = await import("@/server/training/progress");
    actions = await import("@/app/org/[slug]/_training/actions");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    routes = {
      revoke: await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/revoke/route"),
    } as unknown as Record<string, Record<string, Handler>>;
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 2 });

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES
         ($1,$2,'T105',$5), ($3,$4,'T105 B',$6)`,
      [A.id, A.slug, B.id, B.slug, U.owner.id, U.ownerB.id],
    );
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        orgOf(u).id,
        U[u].id,
        ROLE[u],
      ]);
    }
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'P')", [P, A.id]);
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'K', current_date - 30, current_date + 30, 'active')`,
      [K, A.id, P],
    );
    await q("INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)", [
      A.id,
      K,
      U.trainer.id,
    ]);
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    ENR = (
      await q(
        "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
        [A.id, K, U.l1.id],
      )
    ).rows[0].id;
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t105-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------ who may revoke
  describe("authorization", () => {
    it("owner, admin and coordinator can revoke an approved entry", async () => {
      for (const who of ["owner", "admin", "coord"] as const) {
        const e = await approved();
        const r = await svc.revokeApproval(actor(who), e.id, `Wrong date (${who})`);
        expect(r).toMatchObject({
          id: e.id,
          status: "revoked",
          revokedByUserId: U[who].id,
          revocationReason: `Wrong date (${who})`,
        });
        expect(r.revokedAt).toBeInstanceOf(Date);
      }
    });

    it("refused: the assigned trainer (assessor), the learner, and another organization's owner", async () => {
      const e = await approved();
      for (const who of ["trainer", "l1"] as const) {
        await expect(svc.revokeApproval(actor(who), e.id, "No")).rejects.toMatchObject({
          message: `${NOT_MANAGER}.`,
        });
        // The trusted function itself: NULL, nothing changes.
        await asApp(who, async (db) => {
          expect((await db.query(revokeSql, [A.id, e.id, "No"])).rows[0].id).toBeNull();
        });
      }
      // Another tenant: its own org context cannot reach A's entry (not found) ...
      await expect(svc.revokeApproval(actor("ownerB"), e.id, "No")).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await asApp("ownerB", async (db) => {
        expect((await db.query(revokeSql, [B.id, e.id, "No"])).rows[0].id).toBeNull();
        // ... and naming A's organization does not match its context.
        expect((await db.query(revokeSql, [A.id, e.id, "No"])).rows[0].id).toBeNull();
      });
      expect((await row(e.id)).status).toBe("approved");
      expect(await revokeAudits(e.id)).toEqual([]);
    });

    it("no context at all: NULL", async () => {
      const e = await approved();
      const db = await appPool.connect();
      try {
        expect((await db.query(revokeSql, [A.id, e.id, "No"])).rows[0].id).toBeNull();
      } finally {
        db.release();
      }
      expect((await row(e.id)).status).toBe("approved");
    });
  });

  // ------------------------------------------------------------------ rules
  describe("rules", () => {
    it("a reason is required (empty or blank refused; trimmed when stored)", async () => {
      const e = await approved();
      for (const reason of ["", "   ", "\n\t "]) {
        await asApp("coord", async (db) => {
          expect(await attempt(db, revokeSql, [A.id, e.id, reason])).toMatchObject({
            code: "23514",
            message: NO_REASON,
          });
          expect(await attempt(db, revokeSql, [A.id, e.id, null])).toMatchObject({
            message: NO_REASON,
          });
        });
      }
      expect(svc.revokeApprovalSchema.safeParse({ reason: "  " }).success).toBe(false);
      expect(svc.revokeApprovalSchema.safeParse({}).success).toBe(false);
      expect(svc.revokeApprovalSchema.safeParse({ reason: "x".repeat(1001) }).success).toBe(false);
      expect(svc.revokeApprovalSchema.safeParse({ reason: "ok", extra: 1 }).success).toBe(false);
      expect((await row(e.id)).status).toBe("approved");
      const r = await svc.revokeApproval(actor("coord"), e.id, "  Duplicate entry  ");
      expect(r.revocationReason).toBe("Duplicate entry");
    });

    it("only approved entries: submitted, rejected, withdrawn and already revoked are refused", async () => {
      const submitted = await logged();
      const rejected = await svc.reviewHours(
        actor("trainer"),
        (await logged()).id,
        "rejected",
        "Not training",
      );
      const withdrawn = await svc.withdrawMyHours(actor("l1"), (await logged()).id);
      const revoked = await approved();
      await svc.revokeApproval(actor("coord"), revoked.id, "First time");
      for (const e of [submitted, rejected, withdrawn, revoked]) {
        await expect(svc.revokeApproval(actor("coord"), e.id, "Again")).rejects.toMatchObject({
          cause: expect.objectContaining({ message: NOT_APPROVED }),
        });
      }
      expect((await row(submitted.id)).status).toBe("submitted");
      expect((await row(rejected.id)).status).toBe("rejected");
      expect((await row(withdrawn.id)).status).toBe("withdrawn");
      expect((await row(revoked.id)).revocation_reason).toBe("First time");
      // A revoked entry cannot go back to approved, be re-reviewed, edited or withdrawn.
      await expect(
        svc.reviewHours(actor("coord"), revoked.id, "approved", null),
      ).rejects.toBeTruthy();
      await expect(svc.withdrawMyHours(actor("l1"), revoked.id)).rejects.toBeTruthy();
      expect((await row(revoked.id)).status).toBe("revoked");
    });

    it("keeps the original entry and its approval history; nothing is deleted", async () => {
      const e = await approved(45, "History kept");
      const before = await row(e.id);
      const count = async () =>
        Number(
          (await q("SELECT count(*) AS n FROM hour_entries WHERE enrollment_id = $1", [ENR]))
            .rows[0].n,
        );
      const n = await count();
      await svc.revokeApproval(actor("admin"), e.id, "Not part of the program");
      const after = await row(e.id);
      expect(await count()).toBe(n);
      for (const col of [
        "activity_date",
        "minutes",
        "description",
        "category",
        "submitted_at",
        "reviewed_at",
        "reviewed_by_user_id",
        "review_note",
        "learner_user_id",
        "enrollment_id",
      ]) {
        expect(after[col], col).toEqual(before[col]);
      }
      expect(after).toMatchObject({
        status: "revoked",
        revoked_by_user_id: U.admin.id,
        revocation_reason: "Not part of the program",
        withdrawn_at: null,
      });
      expect(after.reviewed_by_user_id).toBe(U.trainer.id);
      expect(after.revoked_at.getTime()).toBeGreaterThanOrEqual(after.reviewed_at.getTime());
      // The approval audit event is still there.
      expect(
        (
          await q(
            "SELECT count(*) AS n FROM audit_events WHERE target_id = $1 AND action = 'hours.approved'",
            [e.id],
          )
        ).rows[0].n,
      ).toBe("1");
    });
  });

  // ------------------------------------------------------------------ totals and progress
  describe("totals, progress and live updates", () => {
    it("revoked hours stop counting: learner totals, review totals, cohort and enrollment progress", async () => {
      const mine = async () => (await svc.listMyHours(actor("l1"), ENR)).totals.approvedMinutes;
      const review = async () =>
        (await views.getHoursReviewData(access("coord"), K)).cohortTotals.approvedMinutes;
      const learnerRow = async () =>
        (await views.getHoursReviewData(access("coord"), K)).totals.find(
          (t) => t.enrollmentId === ENR,
        )!.approvedMinutes;
      const enrollment = async () =>
        (await progress.getEnrollmentProgress(access("coord"), ENR)).enrollment.hours
          .approvedMinutes;
      const cohort = async () =>
        (await progress.getCohortProgress(access("coord"), K)).learners.find(
          (l) => l.enrollmentId === ENR,
        )!.hours.approvedMinutes;
      const all = async () => [
        await mine(),
        await review(),
        await learnerRow(),
        await enrollment(),
        await cohort(),
      ];

      const base = await all();
      expect(new Set(base).size).toBe(1);
      const e = await approved(120, "Counted then revoked");
      expect(await all()).toEqual(base.map((m) => m + 120));
      await svc.revokeApproval(actor("coord"), e.id, "Logged twice");
      expect(await all()).toEqual(base);
      // Pending is not affected either.
      expect((await svc.listMyHours(actor("l1"), ENR)).totals.pendingMinutes).toBe(
        (await svc.listMyHours(actor("l1"), ENR)).entries
          .filter((h) => h.status === "submitted")
          .reduce((s, h) => s + h.minutes, 0),
      );
      expect(svc.totalsOf([{ status: "revoked", minutes: 60 }])).toEqual({
        approvedMinutes: 0,
        pendingMinutes: 0,
      });
    });

    it("the live-progress revision goes up automatically when an approval is revoked", async () => {
      const e = await approved();
      const before = await revision();
      await svc.revokeApproval(actor("coord"), e.id, "Revision check");
      expect(await revision()).toBe(before + 1);
      // A refused revocation changes nothing.
      await expect(svc.revokeApproval(actor("coord"), e.id, "Again")).rejects.toBeTruthy();
      expect(await revision()).toBe(before + 1);
    });

    it("the review page lists revoked entries (status filter) with their reason", async () => {
      const e = await approved(15, "Shown as revoked");
      await svc.revokeApproval(actor("coord"), e.id, "Shown reason");
      const d = await views.getHoursReviewData(access("coord"), K);
      expect(d.queue.some((h) => h.id === e.id)).toBe(false); // default: waiting for review
      const revoked = await views.getHoursReviewData(access("coord"), K, { status: "revoked" });
      expect(revoked.queue.find((h) => h.id === e.id)).toMatchObject({
        status: "revoked",
        revocationReason: "Shown reason",
        revokedByUserId: U.coord.id,
      });
      // The learner sees it too (own entries), with the reason.
      const mine = (await svc.listMyHours(actor("l1"), ENR)).entries.find((h) => h.id === e.id);
      expect(mine).toMatchObject({ status: "revoked", revocationReason: "Shown reason" });
    });
  });

  // ------------------------------------------------------------------ audit
  describe("audit", () => {
    it("hours.approval_revoked with exact details - never the reason", async () => {
      const e = await approved(50, "Audit me");
      await svc.revokeApproval(actor("owner"), e.id, "SECRET-REASON-TEXT");
      const rows = await revokeAudits(e.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_user_id: U.owner.id,
        organization_id: A.id,
        target_type: "hour_entry",
      });
      expect(rows[0].details).toEqual({
        entryId: e.id,
        enrollmentId: ENR,
        learnerUserId: U.l1.id,
        minutes: 50,
        from: "approved",
        to: "revoked",
      });
      expect(JSON.stringify(rows[0].details)).not.toContain("SECRET");
      expect(JSON.stringify(rows[0].details)).not.toContain("Audit me");
    });
  });

  // ------------------------------------------------------------------ bypass attempts
  describe("direct database changes cannot bypass the rules", () => {
    it("the app role has no UPDATE on hour entries (even for owners)", async () => {
      const e = await approved();
      for (const who of ["owner", "coord"] as const) {
        await asApp(who, async (db) => {
          expect(
            await attempt(
              db,
              "UPDATE hour_entries SET status = 'revoked', revocation_reason = 'x' WHERE id = $1",
              [e.id],
            ),
          ).toMatchObject({ code: "42501" });
        });
      }
      expect((await row(e.id)).status).toBe("approved");
    });

    it("guard (superuser with the app context): assessor/learner refused; details, no reason, not approved, un-revoke refused", async () => {
      const e = await approved();
      const submitted = await logged();
      const upd = (set: string, id = e.id) => `UPDATE hour_entries SET ${set} WHERE id = '${id}'`;
      for (const who of ["trainer", "l1"] as const) {
        await asSuper(who, async (db) => {
          expect(
            await attempt(db, upd("status = 'revoked', revocation_reason = 'x'")),
          ).toMatchObject({ code: "42501", message: NOT_MANAGER });
        });
      }
      await asSuper("coord", async (db) => {
        expect(await attempt(db, upd("status = 'revoked'"))).toMatchObject({
          message: NO_REASON,
        });
        expect(
          await attempt(db, upd("status = 'revoked', revocation_reason = '  '")),
        ).toMatchObject({
          message: NO_REASON,
        });
        expect(
          await attempt(db, upd("status = 'revoked', revocation_reason = 'x', minutes = 1")),
        ).toMatchObject({ message: "Hour entry details cannot be changed when revoking" });
        expect(
          await attempt(db, upd("status = 'revoked', revocation_reason = 'x', review_note = 'y'")),
        ).toMatchObject({ message: "Hour entry details cannot be changed when revoking" });
        expect(
          await attempt(db, upd("status = 'revoked', revocation_reason = 'x'", submitted.id)),
        ).toMatchObject({ message: NOT_APPROVED });
        // Setting a reason without revoking, or faking who/when.
        expect(await attempt(db, upd("revocation_reason = 'x'", submitted.id))).toMatchObject({
          message: "Revocation reasons can only be set when revoking",
        });
        // A legitimate revoke through the guard: who/when come from the guard, approval kept.
        const fake = randomUUID();
        await db.query(
          upd(
            `status = 'revoked', revocation_reason = 'x', revoked_by_user_id = '${U.owner.id}', revoked_at = now() - interval '9 days', reviewed_at = NULL, reviewed_by_user_id = '${fake}'`,
          ),
        );
        const r = (await db.query("SELECT * FROM hour_entries WHERE id = $1", [e.id])).rows[0];
        expect(r.revoked_by_user_id).toBe(U.coord.id);
        expect(Date.now() - r.revoked_at.getTime()).toBeLessThan(60_000);
        expect(r.reviewed_by_user_id).toBe(U.trainer.id);
        expect(r.reviewed_at).not.toBeNull();
        // Once revoked, nothing changes any more (un-revoke, edit, new reason).
        for (const set of [
          "status = 'approved'",
          "status = 'submitted'",
          "minutes = 5",
          "revocation_reason = 'changed'",
        ]) {
          expect(await attempt(db, upd(set)), set).toMatchObject({
            message: "Only submitted hour entries can be changed",
          });
        }
      });
      expect((await row(e.id)).status).toBe("approved"); // rolled back
    });

    it("CHECK constraints: revoked fields only on revoked rows; a new entry cannot start revoked", async () => {
      const e = await approved();
      await q("BEGIN");
      try {
        await q("ALTER TABLE hour_entries DISABLE TRIGGER USER");
        const db = admin as unknown as pg.PoolClient;
        expect(
          await attempt(db, "UPDATE hour_entries SET revoked_at = now() WHERE id = $1", [e.id]),
        ).toMatchObject({
          code: "23514",
          message: expect.stringContaining("hour_entries_revocation"),
        });
        expect(
          await attempt(
            db,
            "UPDATE hour_entries SET status = 'revoked', revoked_at = now(), revocation_reason = ' ' WHERE id = $1",
            [e.id],
          ),
        ).toMatchObject({
          code: "23514",
          message: expect.stringContaining("hour_entries_revocation"),
        });
        expect(
          await attempt(
            db,
            "UPDATE hour_entries SET status = 'revoked', revoked_at = now(), revocation_reason = 'x', reviewed_at = NULL, reviewed_by_user_id = NULL WHERE id = $1",
            [e.id],
          ),
        ).toMatchObject({ code: "23514" });
      } finally {
        await q("ROLLBACK");
      }
      await asApp("l1", async (db) => {
        expect(
          await attempt(
            db,
            "INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date, minutes, description, revocation_reason) VALUES ($1,$2,$3,current_date,10,'x','r')",
            [A.id, ENR, U.l1.id],
          ),
        ).toMatchObject({ code: "23514", message: "A new hour entry must be submitted" });
      });
    });
  });

  // ------------------------------------------------------------------ API and Server Action
  describe("API and Server Action", () => {
    it("POST /hours/{id}/revoke: 200 coordinator, 403 assessor and learner, 400 no reason, 422 not approved", async () => {
      const e = await approved();
      expect((await api("POST", "trainer", { entryId: e.id }, { reason: "x" })).status).toBe(403);
      expect((await api("POST", "l1", { entryId: e.id }, { reason: "x" })).status).toBe(403);
      expect((await api("POST", "coord", { entryId: e.id }, { reason: "  " })).status).toBe(400);
      expect((await api("POST", "coord", { entryId: e.id }, {})).status).toBe(400);
      const ok = await api("POST", "coord", { entryId: e.id }, { reason: "Wrong cohort" });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({
        id: e.id,
        status: "revoked",
        revocationReason: "Wrong cohort",
        revokedByUserId: U.coord.id,
      });
      const again = await api("POST", "coord", { entryId: e.id }, { reason: "Again" });
      expect(again.status).toBe(422);
      expect(again.body.error.message).toBe(
        "Only approved hours can be revoked. This entry may already have been revoked - refresh the page to see its current status.",
      );
      expect((await api("POST", "coord", { entryId: randomUUID() }, { reason: "x" })).status).toBe(
        404,
      );
    });

    it("Server Action: coordinator revokes; assessor refused; blank reason refused", async () => {
      const e = await approved();
      const fd = (reason: string) => {
        const f = new FormData();
        f.set("reason", reason);
        return f;
      };
      as("trainer");
      expect(await actions.revokeApprovalAction(A.slug, e.id, idle, fd("x"))).toMatchObject({
        status: "error",
      });
      as("coord");
      expect(await actions.revokeApprovalAction(A.slug, e.id, idle, fd("   "))).toMatchObject({
        status: "error",
      });
      expect((await row(e.id)).status).toBe("approved");
      expect(await actions.revokeApprovalAction(A.slug, e.id, idle, fd("Duplicate"))).toEqual({
        status: "success",
        message:
          "Approval revoked for T105 l1 (30m). These hours no longer count; the entry stays in the history.",
      });
      expect((await row(e.id)).status).toBe("revoked");
      expect(await actions.revokeApprovalAction(A.slug, e.id, idle, fd("Again"))).toEqual({
        status: "error",
        message:
          "Only approved hours can be revoked. This entry may already have been revoked - refresh the page to see its current status.",
      });
    });
  });
});
