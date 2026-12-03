import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OrgAccess } from "@/server/authz/org-access";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 10.7: hours audit history (drizzle/0024_hours_audit_history.sql +
 * src/server/training/hours-audit.ts) - every hours action's audit event, no free text in
 * details, per-entry history for staff and learners, the organization-wide page (owners/admins),
 * filters, pagination and stable order. Real test database, restricted app role.
 */
describe.skipIf(!hasTestDatabase)("hours audit history (real database)", () => {
  let audit: typeof import("@/server/training/hours-audit");
  let svc: typeof import("@/server/training/hours");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t107-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T107 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    assessor: mk("assessor"), // NOT a trainer
    trainer: mk("trainer"), // trainer of K1 and K2
    l1: mk("l1"), // in K1
    l2: mk("l2"), // in K2
    ownerB: mk("ownerb"),
  };
  type Who = keyof typeof U;
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  const ROLE: Record<Who, Role> = {
    owner: "owner",
    admin: "admin",
    coord: "coordinator",
    assessor: "assessor",
    trainer: "assessor",
    l1: "learner",
    l2: "learner",
    ownerB: "owner",
  };
  const A = { id: randomUUID(), slug: `t107-${run}-a` };
  const B = { id: randomUUID(), slug: `t107-${run}-b` };
  const [P, K1, K2, KB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const ENR = { l1: "", l2: "" };
  const E: Record<string, string> = {};
  const SECRET = `SECRET-${run}`;
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const orgOf = (u: Who) => (u === "ownerB" ? B : A);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: orgOf(u).id } });
  const access = (u: Who) =>
    ({
      user: { id: U[u].id, sub: U[u].sub, email: U[u].email, name: U[u].name },
      org: { id: orgOf(u).id, slug: orgOf(u).slug, name: "T107" },
      role: ROLE[u],
    }) as unknown as OrgAccess;
  const today = new Date().toISOString().slice(0, 10);
  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const auditRows = async (entryId: string) =>
    (
      await q(
        "SELECT action, actor_user_id, details FROM audit_events WHERE target_id = $1 ORDER BY created_at, id",
        [entryId],
      )
    ).rows;

  /** Calls a history function as the app role with u's context (or none). */
  async function fn(name: string, u: Who | null, orgId: string, entryId: string | null) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (u) {
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U[u].id, orgOf(u).id],
        );
      }
      return (await db.query(`SELECT * FROM app.${name}($1, $2)`, [orgId, entryId])).rows;
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    audit = await import("@/server/training/hours-audit");
    svc = await import("@/server/training/hours");
    client = await import("@/server/db/client");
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
         ($1,$2,'T107',$5), ($3,$4,'T107 B',$6)`,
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
    const PB = randomUUID();
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'PB')", [PB, B.id]);
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$3,$4,'Audit K1', current_date - 30, current_date + 30, 'active'),
         ($2,$3,$4,'Audit K2', current_date - 30, current_date + 30, 'active'),
         ($5,$6,$7,'Audit KB', current_date - 30, current_date + 30, 'active')`,
      [K1, K2, A.id, P, KB, B.id, PB],
    );
    for (const k of [K1, K2]) {
      await q(
        "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)",
        [A.id, k, U.trainer.id],
      );
    }
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const [l, k] of [
      ["l1", K1],
      ["l2", K2],
    ] as const) {
      ENR[l] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, k, U[l].id],
        )
      ).rows[0].id;
    }
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    const log = (l: "l1" | "l2", extra: Record<string, unknown> = {}) =>
      svc.logHours(actor(l), ENR[l], {
        activityDate: today,
        minutes: 60,
        description: `${SECRET} description`,
        ...extra,
      });
    // e1: every step of the lifecycle.
    E.e1 = (await log("l1", { reviewerUserId: U.trainer.id, category: "classroom" })).id;
    await svc.editMyHours(actor("l1"), E.e1, { minutes: 90, description: `${SECRET} edited` });
    await svc.assignReviewer(actor("coord"), E.e1, null);
    await svc.assignReviewer(actor("coord"), E.e1, U.trainer.id);
    await svc.reviewHours(actor("trainer"), E.e1, "approved", `${SECRET} approval note`);
    await svc.revokeApproval(actor("coord"), E.e1, `${SECRET} revocation reason`);
    // e2: rejected with a reason. e3: withdrawn. e4: l2 (cohort K2), approved.
    E.e2 = (await log("l1")).id;
    await svc.reviewHours(actor("coord"), E.e2, "rejected", `${SECRET} rejection reason`);
    E.e3 = (await log("l1")).id;
    await svc.withdrawMyHours(actor("l1"), E.e3);
    E.e4 = (await log("l2", { category: "online" })).id;
    await svc.reviewHours(actor("trainer"), E.e4, "approved", null);
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t107-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------- the writers (unchanged)
  describe("every hours action writes its audit event (existing writers, unchanged)", () => {
    const base = ["entryId", "enrollmentId", "learnerUserId"];
    it("one event per action, in order, with exactly the expected detail keys", async () => {
      const rows = await auditRows(E.e1);
      expect(rows.map((r) => r.action)).toEqual([
        "hours.submitted",
        "hours.updated",
        "hours.reviewer_assigned",
        "hours.reviewer_assigned",
        "hours.approved",
        "hours.approval_revoked",
      ]);
      const keys = (i: number) => Object.keys(rows[i].details).sort();
      expect(keys(0)).toEqual([...base, "minutes", "category", "reviewerUserId"].sort());
      expect(keys(1)).toEqual([...base, "minutes", "category", "fields"].sort());
      expect(rows[1].details.fields).toEqual(["minutes", "description"]);
      expect(keys(2)).toEqual([...base, "reviewerUserId", "previousReviewerUserId"].sort());
      expect(rows[2].details).toMatchObject({
        reviewerUserId: null,
        previousReviewerUserId: U.trainer.id,
      });
      expect(keys(4)).toEqual([...base, "minutes", "from", "to"].sort());
      expect(keys(5)).toEqual([...base, "minutes", "from", "to"].sort());
      expect(rows.map((r) => r.actor_user_id)).toEqual([
        U.l1.id,
        U.l1.id,
        U.coord.id,
        U.coord.id,
        U.trainer.id,
        U.coord.id,
      ]);
      expect((await auditRows(E.e2)).map((r) => [r.action, r.details.to ?? null])).toEqual([
        ["hours.submitted", null],
        ["hours.rejected", "rejected"],
      ]);
      expect((await auditRows(E.e3)).map((r) => r.action)).toEqual([
        "hours.submitted",
        "hours.withdrawn",
      ]);
      const withdrawn = (await auditRows(E.e3))[1].details;
      expect(Object.keys(withdrawn).sort()).toEqual([...base, "minutes"].sort());
    });

    it("no descriptions, notes, rejection or revocation reasons in ANY hours audit details", async () => {
      const { rows } = await q(
        "SELECT action, details FROM audit_events WHERE organization_id = $1 AND action LIKE 'hours.%'",
        [A.id],
      );
      expect(rows.length).toBeGreaterThanOrEqual(12);
      const allowed = new Set([
        "entryId",
        "enrollmentId",
        "learnerUserId",
        "minutes",
        "category",
        "fields",
        "from",
        "to",
        "reviewerUserId",
        "previousReviewerUserId",
      ]);
      for (const r of rows) {
        expect(JSON.stringify(r.details), r.action).not.toContain(SECRET);
        for (const k of Object.keys(r.details))
          expect(allowed.has(k), `${r.action}.${k}`).toBe(true);
      }
    });

    it("safeHoursDetails drops anything outside the allowlist (defense in depth)", () => {
      expect(
        audit.safeHoursDetails({
          minutes: 30,
          note: "x",
          reason: "y",
          description: "z",
          fields: ["minutes", "<script>"],
          from: "approved",
          to: "bogus",
          reviewerUserId: "not-a-uuid",
        }),
      ).toEqual({ minutes: 30, fields: ["minutes"], from: "approved", reviewerUserId: null });
      expect(audit.safeHoursDetails(null)).toEqual({});
      expect(audit.safeHoursDetails([1, 2])).toEqual({});
    });
  });

  // ------------------------------------------------------------------ staff history
  describe("per-entry history: staff (enrollments:view)", () => {
    it("owner, admin, coordinator and any assessor see the full timeline, chronological", async () => {
      for (const who of ["owner", "admin", "coord", "assessor"] as const) {
        const h = await audit.getEntryHistory(access(who), E.e1);
        expect(h.entry).toMatchObject({ id: E.e1, status: "revoked", minutes: 90 });
        expect(h.events.map((e) => e.action)).toEqual([
          "hours.submitted",
          "hours.updated",
          "hours.reviewer_assigned",
          "hours.reviewer_assigned",
          "hours.approved",
          "hours.approval_revoked",
        ]);
        const times = h.events.map((e) => e.at.getTime());
        expect(times).toEqual([...times].sort((a, b) => a - b));
        expect(h.events[0].actor).toEqual({ id: U.l1.id, name: U.l1.name });
        expect(h.events[4].actor).toEqual({ id: U.trainer.id, name: U.trainer.name });
        expect(h.events[3].details).toEqual({
          reviewerUserId: U.trainer.id,
          previousReviewerUserId: null,
        });
        expect(h.reviewerNames).toEqual({ [U.trainer.id]: U.trainer.name });
        expect(JSON.stringify(h)).not.toContain(SECRET);
      }
    });

    it("refused for learners in the app (403) and empty from the database function", async () => {
      await expect(audit.getEntryHistory(access("l1"), E.e1)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      // Even for their own entry, the staff function returns nothing to a learner.
      expect(await fn("hours_entry_history", "l1", A.id, E.e1)).toEqual([]);
    });

    it("another organization, unknown and malformed ids: not found / no rows", async () => {
      await expect(audit.getEntryHistory(access("ownerB"), E.e1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await fn("hours_entry_history", "ownerB", B.id, E.e1)).toEqual([]);
      expect(await fn("hours_entry_history", "ownerB", A.id, E.e1)).toEqual([]);
      expect(await fn("hours_entry_history", "owner", B.id, E.e1)).toEqual([]);
      await expect(audit.getEntryHistory(access("owner"), randomUUID())).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(audit.getEntryHistory(access("owner"), "nope")).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await fn("hours_entry_history", "owner", A.id, randomUUID())).toEqual([]);
      expect(await fn("hours_entry_history", "owner", A.id, null)).toEqual([]);
      expect(await fn("hours_entry_history", null, A.id, E.e1)).toEqual([]);
    });

    it("the database returns only allowlisted detail keys", async () => {
      const rows = await fn("hours_entry_history", "coord", A.id, E.e1);
      expect(Object.keys(rows[0]).sort()).toEqual(
        ["action", "actor_name", "actor_user_id", "created_at", "details", "event_id"].sort(),
      );
      // A row that somehow held free text would still not leak it (fixture written directly).
      await q("BEGIN");
      try {
        await q(
          `INSERT INTO audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
           VALUES ($1, $2, 'hours.updated', 'hour_entry', $3, $4)`,
          [A.id, U.l1.id, E.e1, JSON.stringify({ minutes: 1, note: SECRET, reason: SECRET })],
        );
        await q("SET LOCAL ROLE credentialtrack_app");
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U.coord.id,
          A.id,
        ]);
        const r = await q("SELECT details FROM app.hours_entry_history($1, $2)", [A.id, E.e1]);
        expect(JSON.stringify(r.rows)).not.toContain(SECRET);
      } finally {
        await q("ROLLBACK");
      }
    });
  });

  // ------------------------------------------------------------------ learner history
  describe("per-entry history: the learner's own entry", () => {
    it("status history only - no reviewer assignments, no actor, no details", async () => {
      const h = await audit.getMyEntryHistory(access("l1"), E.e1);
      expect(h.events.map((e) => e.action)).toEqual([
        "hours.submitted",
        "hours.updated",
        "hours.approved",
        "hours.approval_revoked",
      ]);
      for (const e of h.events) expect(Object.keys(e).sort()).toEqual(["action", "at", "id"]);
      const rows = await fn("my_hours_entry_history", "l1", A.id, E.e1);
      expect(Object.keys(rows[0]).sort()).toEqual(["action", "created_at", "event_id"]);
      expect(JSON.stringify(h)).not.toContain(U.trainer.id);
      expect(JSON.stringify(h)).not.toContain(U.coord.id);
      expect(
        (await audit.getMyEntryHistory(access("l1"), E.e2)).events.map((e) => e.action),
      ).toEqual(["hours.submitted", "hours.rejected"]);
    });

    it("another learner's entry: not found; the function returns nothing", async () => {
      await expect(audit.getMyEntryHistory(access("l2"), E.e1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await fn("my_hours_entry_history", "l2", A.id, E.e1)).toEqual([]);
    });

    it("staff cannot use the learner function or page loader", async () => {
      await expect(audit.getMyEntryHistory(access("owner"), E.e1)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      for (const who of ["owner", "coord", "trainer"] as const) {
        expect(await fn("my_hours_entry_history", who, A.id, E.e1)).toEqual([]);
      }
    });

    it("cross-organization, invalid ids and lost access: nothing", async () => {
      expect(await fn("my_hours_entry_history", "l1", B.id, E.e1)).toEqual([]);
      expect(await fn("my_hours_entry_history", "ownerB", B.id, E.e1)).toEqual([]);
      expect(await fn("my_hours_entry_history", "l1", A.id, randomUUID())).toEqual([]);
      expect(await fn("my_hours_entry_history", null, A.id, E.e1)).toEqual([]);
      await expect(audit.getMyEntryHistory(access("l1"), "nope")).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      // Membership ended: app.learner_can_view_hours is false -> nothing.
      await q("BEGIN");
      try {
        await q("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          U.l1.id,
        ]);
        await q("SET LOCAL ROLE credentialtrack_app");
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U.l1.id,
          A.id,
        ]);
        expect(
          (await q("SELECT * FROM app.my_hours_entry_history($1, $2)", [A.id, E.e1])).rows,
        ).toEqual([]);
      } finally {
        await q("ROLLBACK");
      }
    });

    it("definer functions: helper-role owner, fixed search_path, app role only", async () => {
      const { rows } = await q(
        `SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app_exec,
                p.proacl::text AS acl
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app'
            AND p.proname IN ('hours_entry_history', 'my_hours_entry_history', 'hours_audit_safe_details')
          ORDER BY p.proname`,
      );
      expect(rows.map((r) => [r.proname, r.prosecdef, r.owner, r.app_exec])).toEqual([
        ["hours_audit_safe_details", false, "credentialtrack_rls", false],
        ["hours_entry_history", true, "credentialtrack_rls", true],
        ["my_hours_entry_history", true, "credentialtrack_rls", true],
      ]);
      for (const r of rows) {
        expect(r.proconfig).toEqual(["search_path=pg_catalog"]);
        expect(r.acl).not.toMatch(/(^|[{,])=X/);
      }
    });
  });

  // ------------------------------------------------------------- organization-wide page
  describe("organization-wide hours audit (owners and admins)", () => {
    const ids = (p: { events: { id: string }[] }) => p.events.map((e) => e.id);

    it("owners and admins only (app); RLS hides audit rows from coordinators and assessors", async () => {
      for (const who of ["owner", "admin"] as const) {
        const p = await audit.listOrgHoursAudit(access(who), {});
        expect(p.events.length).toBeGreaterThanOrEqual(12);
      }
      for (const who of ["coord", "assessor", "trainer", "l1"] as const) {
        await expect(audit.listOrgHoursAudit(access(who), {})).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
      const db = await appPool.connect();
      try {
        await db.query("BEGIN");
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U.coord.id, A.id],
        );
        expect(
          (await db.query("SELECT 1 FROM audit_events WHERE organization_id = $1", [A.id])).rows,
        ).toEqual([]);
      } finally {
        await db.query("ROLLBACK").catch(() => {});
        db.release();
      }
    });

    it("another organization's owner never sees these events (not even with A's cohort id)", async () => {
      const mine = new Set(ids(await audit.listOrgHoursAudit(access("owner"), {})));
      const theirs = await audit.listOrgHoursAudit(access("ownerB"), {});
      expect(ids(theirs).some((id) => mine.has(id))).toBe(false);
      expect((await audit.listOrgHoursAudit(access("ownerB"), { cohortId: K1 })).events).toEqual(
        [],
      );
      // And A's owner filtering by B's cohort gets nothing.
      expect((await audit.listOrgHoursAudit(access("owner"), { cohortId: KB })).events).toEqual([]);
    });

    it("events carry learner, cohort and safe details only - no free text", async () => {
      const p = await audit.listOrgHoursAudit(access("owner"), {});
      const revoked = p.events.find((e) => e.action === "hours.approval_revoked")!;
      expect(revoked).toMatchObject({
        entryId: E.e1,
        actor: { id: U.coord.id, name: U.coord.name },
        learner: { id: U.l1.id, name: U.l1.name },
        cohort: { id: K1, name: "Audit K1" },
        details: { minutes: 90, from: "approved", to: "revoked" },
      });
      expect(JSON.stringify(p)).not.toContain(SECRET);
    });

    it("action filter", async () => {
      const p = await audit.listOrgHoursAudit(access("owner"), { action: "hours.rejected" });
      expect(p.events.map((e) => [e.action, e.entryId])).toEqual([["hours.rejected", E.e2]]);
      const assigned = await audit.listOrgHoursAudit(access("admin"), {
        action: "hours.reviewer_assigned",
      });
      expect(assigned.events).toHaveLength(2);
      expect(assigned.events.every((e) => e.entryId === E.e1)).toBe(true);
    });

    it("cohort filter (from the entry's enrollment, not from the details)", async () => {
      const k2 = await audit.listOrgHoursAudit(access("owner"), { cohortId: K2 });
      expect(new Set(k2.events.map((e) => e.entryId))).toEqual(new Set([E.e4]));
      const k1 = await audit.listOrgHoursAudit(access("owner"), { cohortId: K1 });
      expect(k1.events.some((e) => e.entryId === E.e4)).toBe(false);
      const both = await audit.listOrgHoursAudit(access("owner"), {
        cohortId: K2,
        action: "hours.approved",
      });
      expect(both.events.map((e) => [e.action, e.entryId])).toEqual([["hours.approved", E.e4]]);
    });

    it("date range filter (whole UTC days, inclusive)", async () => {
      // Fixture: move e4's submission 10 days back (superuser; the app cannot change audit rows).
      await q(
        "UPDATE audit_events SET created_at = now() - interval '10 days' WHERE target_id = $1 AND action = 'hours.submitted'",
        [E.e4],
      );
      const old = await audit.listOrgHoursAudit(access("owner"), { from: day(-12), to: day(-8) });
      expect(old.events.map((e) => [e.action, e.entryId])).toEqual([["hours.submitted", E.e4]]);
      const todayOnly = await audit.listOrgHoursAudit(access("owner"), { from: today, to: today });
      expect(
        todayOnly.events.some((e) => e.action === "hours.submitted" && e.entryId === E.e4),
      ).toBe(false);
      expect(todayOnly.events.length).toBeGreaterThan(0);
      expect((await audit.listOrgHoursAudit(access("owner"), { from: day(1) })).events).toEqual([]);
      expect((await audit.listOrgHoursAudit(access("owner"), { to: day(-20) })).events).toEqual([]);
    });

    it("pagination: 25 per page, newest first, created_at then id (deterministic), no gaps or repeats", async () => {
      // 14 more events (submissions) so the organization has more than one page.
      for (let i = 0; i < 14; i++) {
        await svc.logHours(actor("l2"), ENR.l2, {
          activityDate: today,
          minutes: 10,
          description: "Page filler",
        });
      }
      // Several events with the SAME time: the id decides their order.
      await q(
        `UPDATE audit_events SET created_at = '2026-01-01T00:00:00Z'
          WHERE organization_id = $1 AND target_id IN (SELECT id::text FROM hour_entries WHERE description = 'Page filler')`,
        [A.id],
      );
      const expected = (
        await q(
          `SELECT id FROM audit_events WHERE organization_id = $1 AND target_type = 'hour_entry'
             AND action LIKE 'hours.%' ORDER BY created_at DESC, id DESC`,
          [A.id],
        )
      ).rows.map((r) => r.id);
      expect(expected.length).toBeGreaterThan(audit.HOURS_AUDIT_PAGE_SIZE);
      const p1 = await audit.listOrgHoursAudit(access("owner"), { page: 1 });
      const p2 = await audit.listOrgHoursAudit(access("owner"), { page: "2" });
      expect(p1.events).toHaveLength(audit.HOURS_AUDIT_PAGE_SIZE);
      expect(p1.hasNext).toBe(true);
      expect(p2.hasNext).toBe(false);
      expect([...ids(p1), ...ids(p2)]).toEqual(expected);
      // Same request, same order.
      expect(ids(await audit.listOrgHoursAudit(access("owner"), { page: 1 }))).toEqual(ids(p1));
      expect((await audit.listOrgHoursAudit(access("owner"), { page: 3 })).events).toEqual([]);
    }, 30_000); // 14 inserts: allow for a busy machine

    it("invalid filters are refused (validated before any query)", async () => {
      const bad = [
        { action: "hours.deleted" },
        { action: "membership.role_changed" },
        { cohortId: "x" },
        { from: "2026-13-01" },
        { to: "yesterday" },
        { from: "2026-02-10", to: "2026-02-01" },
        { page: 0 },
        { page: "abc" },
        { page: 1001 },
        { page: 1.5 },
        { action: ["hours.approved", "hours.rejected"] },
      ];
      for (const input of bad) {
        expect(audit.hoursAuditFilterSchema.safeParse(input).success, JSON.stringify(input)).toBe(
          false,
        );
        await expect(audit.listOrgHoursAudit(access("owner"), input)).rejects.toBeTruthy();
      }
      // Blank form fields mean "no filter".
      expect(
        audit.hoursAuditFilterSchema.parse({
          action: "",
          cohortId: "",
          from: "",
          to: "",
          page: "",
        }),
      ).toEqual({ page: 1 });
    });
  });
});
