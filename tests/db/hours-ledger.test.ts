import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OrgAccess } from "@/server/authz/org-access";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 10.6: approved-hours ledger (src/server/training/ledger.ts) - permissions and tenant
 * isolation, date order, running totals, category totals, revoked entries, and consistency with
 * the progress loaders/calculator. Real test database, restricted app role.
 */
describe.skipIf(!hasTestDatabase)("approved-hours ledger (real database)", () => {
  let ledger: typeof import("@/server/training/ledger");
  let svc: typeof import("@/server/training/hours");
  let progress: typeof import("@/server/training/progress");
  let calc: typeof import("@/server/training/progress-calc");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t106-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T106 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"), // assessor, NOT a trainer of the cohort
    trainer: mk("trainer"), // assessor, active trainer of K (approves)
    l1: mk("l1"),
    l2: mk("l2"),
    ownerB: mk("ownerb"), // owner of ANOTHER organization
  };
  type Who = keyof typeof U;
  type Role = "owner" | "coordinator" | "assessor" | "learner";
  const ROLE: Record<Who, Role> = {
    owner: "owner",
    coord: "coordinator",
    assessor: "assessor",
    trainer: "assessor",
    l1: "learner",
    l2: "learner",
    ownerB: "owner",
  };
  const A = { id: randomUUID(), slug: `t106-${run}-a` };
  const B = { id: randomUUID(), slug: `t106-${run}-b` };
  const [P, K] = [randomUUID(), randomUUID()];
  const ENR: Record<"l1" | "l2", string> = { l1: "", l2: "" };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const orgOf = (u: Who) => (u === "ownerB" ? B : A);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: orgOf(u).id } });
  const access = (u: Who) =>
    ({
      user: { id: U[u].id, sub: U[u].sub, email: U[u].email, name: U[u].name },
      org: { id: orgOf(u).id, slug: orgOf(u).slug, name: "T106" },
      role: ROLE[u],
    }) as unknown as OrgAccess;
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

  /** l1's entries: id by label. */
  const E: Record<string, string> = {};

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    ledger = await import("@/server/training/ledger");
    svc = await import("@/server/training/hours");
    progress = await import("@/server/training/progress");
    calc = await import("@/server/training/progress-calc");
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
         ($1,$2,'T106',$5), ($3,$4,'T106 B',$6)`,
      [A.id, A.slug, B.id, B.slug, U.owner.id, U.ownerB.id],
    );
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        orgOf(u).id,
        U[u].id,
        ROLE[u],
      ]);
    }
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'Ledger program')", [
      P,
      A.id,
    ]);
    await q(
      `INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes)
       VALUES ($1, $2, 'min_hours', 600)`,
      [A.id, P],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'Ledger cohort', current_date - 60, current_date + 30, 'active')`,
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
    for (const l of ["l1", "l2"] as const) {
      ENR[l] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, K, U[l].id],
        )
      ).rows[0].id;
    }
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    // l1: logged OUT of date order on purpose.
    const log = async (
      label: string,
      days: number,
      minutes: number,
      category: "classroom" | "practical" | "online" | "supervised_placement" | "other",
    ) => {
      E[label] = (
        await svc.logHours(actor("l1"), ENR.l1, {
          activityDate: daysAgo(days),
          minutes,
          description: `Ledger ${label}`,
          category,
        })
      ).id;
    };
    await log("late", 2, 90, "online");
    await log("early", 20, 120, "classroom");
    await log("mid", 10, 60, "practical");
    await log("revoked", 15, 240, "classroom");
    await log("pending", 5, 30, "other");
    await log("rejected", 8, 45, "other");
    await log("withdrawn", 7, 15, "other");
    for (const label of ["late", "early", "mid", "revoked"]) {
      await svc.reviewHours(actor("trainer"), E[label], "approved", null);
    }
    await svc.reviewHours(actor("coord"), E.rejected, "rejected", "Not training");
    await svc.withdrawMyHours(actor("l1"), E.withdrawn);
    await svc.revokeApproval(actor("coord"), E.revoked, "Logged twice");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t106-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------ permissions
  describe("permissions and tenant isolation", () => {
    it("staff ledger: owner, coordinator and any assessor (not only trainers) - like learner progress", async () => {
      for (const who of ["owner", "coord", "assessor", "trainer"] as const) {
        const l = await ledger.getEnrollmentHourLedger(access(who), ENR.l1);
        expect(l.enrollment).toMatchObject({ id: ENR.l1, learner: { id: U.l1.id } });
        expect(l.entries).toHaveLength(3); // approved
        expect(l.revoked).toHaveLength(1); // revoked, separate
      }
    });

    it("staff ledger refused for learners (even their own enrollment)", async () => {
      for (const who of ["l1", "l2"] as const) {
        await expect(ledger.getEnrollmentHourLedger(access(who), ENR.l1)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
    });

    it("another organization cannot see it; unknown and malformed ids are not found", async () => {
      await expect(ledger.getEnrollmentHourLedger(access("ownerB"), ENR.l1)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        ledger.getEnrollmentHourLedger(access("owner"), randomUUID()),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(ledger.getEnrollmentHourLedger(access("owner"), "nope")).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });

    it("My approved hours: learners only, and only their own entries", async () => {
      for (const who of ["owner", "coord", "assessor"] as const) {
        await expect(ledger.getMyHourLedgers(access(who))).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
      const mine = await ledger.getMyHourLedgers(access("l1"));
      expect(mine.map((m) => m.enrollmentId)).toEqual([ENR.l1]);
      expect(mine[0]).toMatchObject({
        available: true,
        cohort: { id: K, name: "Ledger cohort" },
        program: { id: P, name: "Ledger program" },
      });
      const other = await ledger.getMyHourLedgers(access("l2"));
      expect(other.map((m) => m.enrollmentId)).toEqual([ENR.l2]);
      expect(other[0].entries).toEqual([]);
      expect(other[0].totals.approvedMinutes).toBe(0);
    });
  });

  // ------------------------------------------------------------------ contents
  describe("contents", () => {
    it("approved entries and revoked approvals are SEPARATE lists, each in activity-date order", async () => {
      const l = await ledger.getEnrollmentHourLedger(access("coord"), ENR.l1);
      expect(l.entries.map((e) => e.id)).toEqual([E.early, E.mid, E.late]);
      expect(l.revoked.map((e) => e.id)).toEqual([E.revoked]);
      expect(l.entries.map((e) => e.activityDate)).toEqual(
        [...l.entries.map((e) => e.activityDate)].sort(),
      );
      for (const label of ["pending", "rejected", "withdrawn"]) {
        expect([...l.entries, ...l.revoked].some((e) => e.id === E[label])).toBe(false);
      }
    });

    it("category, reviewer and review date on every approved entry", async () => {
      const l = await ledger.getEnrollmentHourLedger(access("coord"), ENR.l1);
      expect(l.entries.map((e) => e.category)).toEqual(["classroom", "practical", "online"]);
      for (const e of l.entries) {
        expect(e.reviewer).toEqual({ id: U.trainer.id, name: U.trainer.name });
        expect(e.reviewedAt).toBeInstanceOf(Date);
      }
    });

    it("running total counts approved entries only; the revoked one is listed separately", async () => {
      const l = await ledger.getEnrollmentHourLedger(access("coord"), ENR.l1);
      expect(l.entries.map((e) => e.runningApprovedMinutes)).toEqual([120, 180, 270]);
      expect(l.revoked[0]).toMatchObject({
        minutes: 240,
        category: "classroom",
        description: "Ledger revoked",
        revocationReason: "Logged twice",
        reviewer: { id: U.trainer.id }, // the approval stays as history
      });
      expect(l.revoked[0].revokedAt).toBeInstanceOf(Date);
      expect(l.totals).toMatchObject({ approvedMinutes: 270, revokedMinutes: 240 });
    });

    it("staff see WHO revoked (name and id from the users table, members only)", async () => {
      for (const who of ["owner", "coord", "assessor"] as const) {
        const l = await ledger.getEnrollmentHourLedger(access(who), ENR.l1);
        expect(l.revoked[0].revoker).toEqual({ id: U.coord.id, name: U.coord.name });
      }
      // The revoker is only shown while still a member (same rule as the approver).
      await q("BEGIN");
      try {
        await q("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          U.coord.id,
        ]);
        await q("SET LOCAL ROLE credentialtrack_app");
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U.owner.id,
          A.id,
        ]);
        const { rows } = await q("SELECT id, name FROM users WHERE id = $1", [U.coord.id]);
        expect(rows).toEqual([]); // so the ledger shows "(former member)"
      } finally {
        await q("ROLLBACK");
      }
    });

    it("category totals: approved only (the revoked classroom entry does not count)", async () => {
      const l = await ledger.getEnrollmentHourLedger(access("coord"), ENR.l1);
      expect(l.totals.byCategory).toEqual([
        { category: "classroom", approvedMinutes: 120 },
        { category: "practical", approvedMinutes: 60 },
        { category: "online", approvedMinutes: 90 },
        { category: "supervised_placement", approvedMinutes: 0 },
        { category: "other", approvedMinutes: 0 },
      ]);
    });

    it("the learner sees the same ledger - approver and revoker NAMES only (no ids, no emails)", async () => {
      const staff = await ledger.getEnrollmentHourLedger(access("coord"), ENR.l1);
      const [mine] = await ledger.getMyHourLedgers(access("l1"));
      expect(mine.entries).toEqual(
        staff.entries.map((e) => ({ ...e, reviewer: { id: null, name: U.trainer.name } })),
      );
      expect(mine.revoked).toEqual(
        staff.revoked.map((e) => ({
          ...e,
          reviewer: { id: null, name: U.trainer.name },
          revoker: { id: null, name: U.coord.name },
        })),
      );
      expect(mine.totals).toEqual(staff.totals);
      const json = JSON.stringify(mine);
      for (const u of [U.trainer, U.coord]) {
        expect(json).not.toContain(u.id);
        expect(json).not.toContain(u.email);
      }
    });

    it("staff ledger unchanged: reviewer id and name from the users table", async () => {
      const l = await ledger.getEnrollmentHourLedger(access("assessor"), ENR.l1);
      expect(l.entries.map((e) => e.reviewer)).toEqual(
        l.entries.map(() => ({ id: U.trainer.id, name: U.trainer.name })),
      );
    });
  });

  // ------------------------------------------------------------ reviewer names (0023)
  describe("app.my_hour_reviewer_names (learner reviewer names)", () => {
    const fnSql = "SELECT * FROM app.my_hour_reviewer_names($1, $2::uuid[])";
    const allIds = () => Object.values(E);
    /** Calls the function as the app role, with u's context (or none). */
    async function names(u: Who | null, orgId: string, ids: (string | null)[] | null) {
      const db = await appPool.connect();
      try {
        await db.query("BEGIN");
        if (u) {
          await db.query(
            "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
            [U[u].id, orgOf(u).id],
          );
        }
        return (await db.query(fnSql, [orgId, ids])).rows;
      } finally {
        await db.query("ROLLBACK").catch(() => {});
        db.release();
      }
    }
    /** Same, inside a superuser transaction that first changes data (then rolls it all back). */
    async function namesAfter(change: string, params: unknown[], u: Who, ids: string[]) {
      await q("BEGIN");
      try {
        await q(change, params);
        await q("SET LOCAL ROLE credentialtrack_app");
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U[u].id,
          orgOf(u).id,
        ]);
        return (await q(fnSql, [orgOf(u).id, ids])).rows;
      } finally {
        await q("ROLLBACK");
      }
    }
    const ledgerIds = () => [E.early, E.revoked, E.mid, E.late];

    it("the learner gets approver and revoker names for their own approved and revoked entries only", async () => {
      const rows = await names("l1", A.id, allIds());
      expect(rows.map((r) => r.entry_id).sort()).toEqual([...ledgerIds()].sort());
      for (const r of rows) {
        expect(r).toEqual({
          entry_id: r.entry_id,
          reviewer_name: U.trainer.name,
          // 0025: who revoked - only on the revoked entry.
          revoker_name: r.entry_id === E.revoked ? U.coord.name : null,
        });
      }
      // Only three columns: no user ids, no emails.
      expect(Object.keys(rows[0]).sort()).toEqual(["entry_id", "reviewer_name", "revoker_name"]);
    });

    it("submitted, rejected and withdrawn entries give nothing (the rejected one has a reviewer)", async () => {
      expect(await names("l1", A.id, [E.pending, E.rejected, E.withdrawn])).toEqual([]);
    });

    it("another learner gets nothing for l1's entries", async () => {
      expect(await names("l2", A.id, allIds())).toEqual([]);
    });

    it("staff get nothing either (it is for the learner's OWN entries; staff use the users table)", async () => {
      for (const who of ["owner", "coord", "trainer"] as const) {
        expect(await names(who, A.id, allIds())).toEqual([]);
      }
    });

    it("cross-organization: another org's owner, or a mismatched organization id, gets nothing", async () => {
      expect(await names("ownerB", B.id, allIds())).toEqual([]);
      expect(await names("ownerB", A.id, allIds())).toEqual([]);
      expect(await names("l1", B.id, allIds())).toEqual([]);
    });

    it("unknown, empty, null and no-context requests give nothing", async () => {
      expect(await names("l1", A.id, [randomUUID(), randomUUID()])).toEqual([]);
      expect(await names("l1", A.id, [])).toEqual([]);
      expect(await names("l1", A.id, null)).toEqual([]);
      expect(await names("l1", A.id, [null])).toEqual([]);
      expect(await names(null, A.id, allIds())).toEqual([]);
    });

    it("each name only while that person is a member; nothing once the learner may no longer see the hours", async () => {
      const leave = (userId: string) =>
        namesAfter(
          "DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2",
          [A.id, userId],
          "l1",
          ledgerIds(),
        );
      // The approver left: only the revoked entry still has a visible name (its revoker).
      expect(await leave(U.trainer.id)).toEqual([
        { entry_id: E.revoked, reviewer_name: null, revoker_name: U.coord.name },
      ]);
      // The revoker left: the revoked entry keeps its approver's name, no revoker name.
      const withoutRevoker = await leave(U.coord.id);
      expect(withoutRevoker.find((r) => r.entry_id === E.revoked)).toEqual({
        entry_id: E.revoked,
        reviewer_name: U.trainer.name,
        revoker_name: null,
      });
      // The learner's own membership ended: nothing at all.
      expect(await leave(U.l1.id)).toEqual([]);
      // Rolled back: still there.
      expect(await names("l1", A.id, ledgerIds())).toHaveLength(4);
    });

    it("another learner gets no revoker information, even naming the revoked entry directly", async () => {
      expect(await names("l2", A.id, [E.revoked])).toEqual([]);
      expect(await names("ownerB", B.id, [E.revoked])).toEqual([]);
    });

    it("migration 0023 is unchanged; 0025 replaced the same function (one version, three columns)", async () => {
      const file = readFileSync(
        path.join(process.cwd(), "drizzle", "0023_hour_reviewer_names.sql"),
      );
      expect(createHash("sha256").update(file).digest("hex")).toBe(
        "d7b6f00307ba2e200b87081b2a89f51823872cdcba1e92ffec98f3ec922a8a95",
      );
      const { rows } = await q(
        `SELECT pg_get_function_result(p.oid) AS result, pg_get_function_identity_arguments(p.oid) AS args
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname = 'my_hour_reviewer_names'`,
      );
      expect(rows).toEqual([
        {
          args: "p_org_id uuid, p_entry_ids uuid[]",
          result: "TABLE(entry_id uuid, reviewer_name text, revoker_name text)",
        },
      ]);
    });

    it("no reviewer details through other queries: the learner still cannot read the reviewer's user row", async () => {
      const db = await appPool.connect();
      try {
        await db.query("BEGIN");
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U.l1.id, A.id],
        );
        expect(
          (await db.query("SELECT id, name, email FROM users WHERE id = $1", [U.trainer.id])).rows,
        ).toEqual([]);
        expect(
          (await db.query("SELECT user_id FROM memberships WHERE user_id = $1", [U.trainer.id]))
            .rows,
        ).toEqual([]);
      } finally {
        await db.query("ROLLBACK").catch(() => {});
        db.release();
      }
    });

    it("definer function: owned by the helper role, fixed search_path, app role only (no PUBLIC)", async () => {
      const { rows } = await q(
        `SELECT p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig, p.provolatile,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app_exec,
                p.proacl::text AS acl
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname = 'my_hour_reviewer_names'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        prosecdef: true,
        owner: "credentialtrack_rls",
        proconfig: ["search_path=pg_catalog"],
        provolatile: "s",
        app_exec: true,
      });
      expect(rows[0].acl).not.toMatch(/(^|[{,])=X/);
    });
  });

  // -------------------------------------------------- the exact example (60 / 30 / 45)
  describe("exact example: 60 classroom + 30 online approved, 45 practical revoked", () => {
    it("staff and learner ledgers, category totals, running total and progress agree", async () => {
      const ids: Record<string, string> = {};
      for (const [label, days, minutes, category] of [
        ["classroom", 12, 60, "classroom"],
        ["practical", 11, 45, "practical"],
        ["online", 10, 30, "online"],
      ] as const) {
        ids[label] = (
          await svc.logHours(actor("l2"), ENR.l2, {
            activityDate: daysAgo(days),
            minutes,
            description: `Example ${label}`,
            category,
          })
        ).id;
        await svc.reviewHours(actor("trainer"), ids[label], "approved", null);
      }
      await svc.revokeApproval(actor("coord"), ids.practical, "Not part of the program");

      const staff = await ledger.getEnrollmentHourLedger(access("coord"), ENR.l2);
      const [mine] = await ledger.getMyHourLedgers(access("l2"));
      for (const l of [staff, mine]) {
        expect(l.totals.approvedMinutes).toBe(90);
        expect(l.totals.byCategory).toEqual([
          { category: "classroom", approvedMinutes: 60 },
          { category: "practical", approvedMinutes: 0 },
          { category: "online", approvedMinutes: 30 },
          { category: "supervised_placement", approvedMinutes: 0 },
          { category: "other", approvedMinutes: 0 },
        ]);
        // Revoked section: the 45 practical minutes, on their own.
        expect(l.revoked.map((e) => [e.id, e.minutes, e.category])).toEqual([
          [ids.practical, 45, "practical"],
        ]);
        expect(l.totals.revokedMinutes).toBe(45);
        // The running total never includes the revoked 45.
        expect(l.entries.map((e) => [e.id, e.runningApprovedMinutes])).toEqual([
          [ids.classroom, 60],
          [ids.online, 90],
        ]);
      }
      expect(mine.revoked[0]).toMatchObject({
        revocationReason: "Not part of the program",
        reviewer: { id: null, name: U.trainer.name },
        revoker: { id: null, name: U.coord.name },
      });
      // Progress counts the same 90 minutes.
      const p = await progress.getEnrollmentProgress(access("coord"), ENR.l2);
      expect(p.enrollment.hours.approvedMinutes).toBe(90);
      const my = (await progress.getMyProgress(access("l2"))).enrollments.find(
        (e) => e.enrollmentId === ENR.l2,
      )!;
      expect(my.hours.approvedMinutes).toBe(90);
    });
  });

  // ------------------------------------------------------------------ consistency
  describe("consistency with the progress calculator", () => {
    const check = async () => {
      const l = await ledger.getEnrollmentHourLedger(access("coord"), ENR.l1);
      const p = await progress.getEnrollmentProgress(access("coord"), ENR.l1);
      const cohort = await progress.getCohortProgress(access("coord"), K);
      const [mine] = await ledger.getMyHourLedgers(access("l1"));
      const myProgress = (await progress.getMyProgress(access("l1"))).enrollments.find(
        (e) => e.enrollmentId === ENR.l1,
      )!;
      // Same approved minutes everywhere.
      expect(l.totals.approvedMinutes).toBe(p.enrollment.hours.approvedMinutes);
      expect(l.totals.approvedMinutes).toBe(
        cohort.learners.find((x) => x.enrollmentId === ENR.l1)!.hours.approvedMinutes,
      );
      expect(mine.totals.approvedMinutes).toBe(myProgress.hours.approvedMinutes);
      // Feeding the ledger total to the calculator gives exactly the loader's progress.
      expect(
        calc.calculateProgress(
          p.requirements,
          { ...p.enrollment.hours, approvedMinutes: l.totals.approvedMinutes },
          p.completions.map((c) => ({
            kind: c.kind,
            courseId: c.courseId,
            moduleId: c.moduleId,
            status: c.status,
          })),
        ),
      ).toEqual(p.enrollment.progress);
      return { l, p };
    };

    it("ledger totals match the progress loaders (staff and learner)", async () => {
      const { l, p } = await check();
      expect(l.totals.approvedMinutes).toBe(270);
      expect(p.enrollment.progress.percent).toBe(45); // 270 of 600 minutes
    });

    it("still matches after another approval and another revocation", async () => {
      await svc.reviewHours(actor("trainer"), E.pending, "approved", null);
      const after1 = await check();
      expect(after1.l.totals.approvedMinutes).toBe(300);
      expect(after1.l.entries.find((e) => e.id === E.pending)).toMatchObject({
        category: "other",
        runningApprovedMinutes: 210,
      });
      await svc.revokeApproval(actor("owner"), E.late, "Wrong date");
      const after2 = await check();
      expect(after2.l.totals.approvedMinutes).toBe(210);
      expect(after2.l.totals.revokedMinutes).toBe(330);
      // The newly revoked entry moved to the revoked list; the running total ends at 210.
      expect(after2.l.entries.some((e) => e.id === E.late)).toBe(false);
      expect(after2.l.revoked.map((e) => e.id)).toEqual([E.revoked, E.late]);
      expect(after2.l.revoked[1].revoker).toEqual({ id: U.owner.id, name: U.owner.name });
      expect(after2.l.entries.at(-1)).toMatchObject({ id: E.pending, runningApprovedMinutes: 210 });
    });
  });
});
