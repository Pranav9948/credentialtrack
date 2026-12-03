import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import type { OrgAccess } from "@/server/authz/org-access";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 10.8: review queue usability - status / category / assigned-to-me filters, sorting with a
 * deterministic tie-breaker, paging in the database, validation, permissions, individual
 * approve/reject actions with clear messages, and no bulk decisions anywhere. Real test
 * database, restricted app role.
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

describe.skipIf(!hasTestDatabase)("review queue (real database)", () => {
  let svc: typeof import("@/server/training/hours");
  let views: typeof import("@/server/training/views");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let routes: Record<string, Record<string, Handler>>;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t108-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T108 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    trainerA: mk("trainera"), // assessor, trainer of K
    trainerB: mk("trainerb"), // assessor, trainer of K
    assessorX: mk("assessorx"), // assessor, no trainer assignment
    l1: mk("l1"),
    l2: mk("l2"),
    l3: mk("l3"), // in K2 only
    ownerB: mk("ownerb"),
  };
  type Who = keyof typeof U;
  type Role = "owner" | "coordinator" | "assessor" | "learner";
  const ROLE: Record<Who, Role> = {
    owner: "owner",
    coord: "coordinator",
    trainerA: "assessor",
    trainerB: "assessor",
    assessorX: "assessor",
    l1: "learner",
    l2: "learner",
    l3: "learner",
    ownerB: "owner",
  };
  const A = { id: randomUUID(), slug: `t108-${run}-a` };
  const B = { id: randomUUID(), slug: `t108-${run}-b` };
  const [P, K, K2, K3] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const ENR: Record<string, string> = {};
  const E: Record<string, string> = {};
  const idle = { status: "idle" as const };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const orgOf = (u: Who) => (u === "ownerB" ? B : A);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: orgOf(u).id } });
  const access = (u: Who) =>
    ({
      user: { id: U[u].id, sub: U[u].sub, email: U[u].email, name: U[u].name },
      org: { id: orgOf(u).id, slug: orgOf(u).slug, name: "T108" },
      role: ROLE[u],
    }) as unknown as OrgAccess;
  const as = (u: Who) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const list = async (u: Who, query: Record<string, unknown> = {}, cohort = K) =>
    (await svc.listReviewQueue(access(u), cohort, query)).entries.map((e) => e.id);
  const label = (ids: string[]) => ids.map((id) => Object.keys(E).find((k) => E[k] === id) ?? "?");
  const STALE =
    "This entry has already been reviewed or withdrawn, so it can no longer be changed. Refresh the page to see its current status.";

  /** Calls an API route as u (a real signed session cookie, as in production). */
  async function api(
    route: string,
    method: string,
    u: Who,
    params: Record<string, string>,
    queryString = "",
    body?: unknown,
  ) {
    const c = await helpers.sessionCookie(
      helpers.makeSession({
        user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
      }),
    );
    const headers = new Headers({ cookie: `ct_session=${c.ct_session}` });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new NextRequest(`http://localhost:3000/api/v1/x${queryString}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await routes[route][method](req, {
      params: Promise.resolve({ slug: orgOf(u).slug, ...params }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  }
  const queue = (u: Who, cohortId: string, queryString = "") =>
    api("cohortHours", "GET", u, { cohortId }, queryString);
  /** The ids the database itself returns for a cohort, in a given SQL order (the expectation). */
  const expected = async (cohortId: string, where: string, order: string) =>
    (
      await q(
        `SELECT h.id FROM hour_entries h
           JOIN enrollments e ON e.organization_id = h.organization_id AND e.id = h.enrollment_id
          WHERE e.cohort_id = $1 AND ${where} ORDER BY ${order}`,
        [cohortId],
      )
    ).rows.map((r) => r.id as string);
  /** Every page of a query, following meta.hasNext - checks each page's metadata on the way. */
  async function allPages(u: Who, cohortId: string, params: string, pageSize: number) {
    const ids: string[] = [];
    for (let page = 1; page < 100; page++) {
      const res = await queue(u, cohortId, `?${params}&pageSize=${pageSize}&page=${page}`);
      expect(res.status).toBe(200);
      expect(res.body.meta).toMatchObject({ page, pageSize, hasPrevious: page > 1 });
      expect(res.body.data.length).toBeLessThanOrEqual(pageSize);
      ids.push(...res.body.data.map((h: { id: string }) => h.id));
      if (!res.body.meta.hasNext) break;
      expect(res.body.data).toHaveLength(pageSize); // only the last page may be short
    }
    return ids;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/hours");
    views = await import("@/server/training/views");
    actions = await import("@/app/org/[slug]/_training/actions");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    routes = {
      cohortHours: await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/hours/route"),
      approve: await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/approve/route"),
      reject: await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/reject/route"),
    } as unknown as Record<string, Record<string, Handler>>;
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
      `INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES
         ($1,$2,'T108',$5), ($3,$4,'T108 B',$6)`,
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
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$4,$5,'Q K', current_date - 30, current_date + 30, 'active'),
         ($2,$4,$5,'Q K2', current_date - 30, current_date + 30, 'active'),
         ($3,$4,$5,'Q K3', current_date - 30, current_date + 30, 'active')`,
      [K, K2, K3, A.id, P],
    );
    for (const t of ["trainerA", "trainerB"] as const) {
      await q(
        "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)",
        [A.id, K, U[t].id],
      );
    }
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const [key, l, k] of [
      ["l1", "l1", K],
      ["l2", "l2", K],
      ["l3", "l3", K2],
      ["l1k3", "l1", K3],
    ] as const) {
      ENR[key] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, k, U[l].id],
        )
      ).rows[0].id;
    }
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    const log = async (
      key: string,
      l: "l1" | "l2" | "l3",
      days: number,
      category: "classroom" | "practical" | "online" | "supervised_placement" | "other",
      reviewer?: Who,
    ) => {
      E[key] = (
        await svc.logHours(actor(l), ENR[l], {
          activityDate: day(days),
          minutes: 30,
          description: `Queue ${key}`,
          category,
          ...(reviewer ? { reviewerUserId: U[reviewer].id } : {}),
        })
      ).id;
    };
    // Submitted (logged in this order).
    await log("s1", "l1", -5, "classroom", "trainerA");
    await log("s2", "l2", -2, "online", "trainerB");
    await log("s3", "l1", -9, "online");
    await log("s4", "l2", -1, "classroom", "trainerA");
    // Decided.
    await log("a1", "l1", -7, "practical");
    await svc.reviewHours(actor("trainerA"), E.a1, "approved", null);
    await log("r1", "l2", -3, "other");
    await svc.reviewHours(actor("coord"), E.r1, "rejected", "Not training");
    await log("w1", "l1", -4, "other");
    await svc.withdrawMyHours(actor("l1"), E.w1);
    await log("v1", "l2", -6, "supervised_placement");
    await svc.reviewHours(actor("coord"), E.v1, "approved", null);
    await svc.revokeApproval(actor("coord"), E.v1, "Duplicate");
    // Another cohort: never in K's queue.
    await log("k2", "l3", -2, "classroom");
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t108-${run}-%`]);
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------ filters
  describe("filters", () => {
    it("default: waiting for review only, oldest submission first; other cohorts never included", async () => {
      expect(label(await list("coord"))).toEqual(["s1", "s2", "s3", "s4"]);
    });

    it("status filter: each status, and all", async () => {
      expect(label(await list("coord", { status: "approved" }))).toEqual(["a1"]);
      expect(label(await list("coord", { status: "rejected" }))).toEqual(["r1"]);
      expect(label(await list("coord", { status: "withdrawn" }))).toEqual(["w1"]);
      expect(label(await list("coord", { status: "revoked" }))).toEqual(["v1"]);
      expect(label(await list("coord", { status: "all" })).sort()).toEqual(
        ["s1", "s2", "s3", "s4", "a1", "r1", "w1", "v1"].sort(),
      );
    });

    it("category filter", async () => {
      expect(label(await list("coord", { category: "classroom" }))).toEqual(["s1", "s4"]);
      expect(label(await list("coord", { category: "online" }))).toEqual(["s2", "s3"]);
      expect(label(await list("coord", { category: "practical" }))).toEqual([]);
      expect(label(await list("coord", { status: "all", category: "practical" }))).toEqual(["a1"]);
    });

    it("category filter: supervised_placement and other, alone and with status filters", async () => {
      // Waiting for review: none of these categories.
      expect(label(await list("coord", { category: "supervised_placement" }))).toEqual([]);
      expect(label(await list("coord", { category: "other" }))).toEqual([]);
      // All statuses: exactly the matching entries, other categories excluded.
      expect(
        label(await list("coord", { status: "all", category: "supervised_placement" })),
      ).toEqual(["v1"]);
      expect(label(await list("coord", { status: "all", category: "other" }))).toEqual([
        "r1",
        "w1",
      ]);
      // Combined with a status.
      expect(
        label(await list("coord", { status: "revoked", category: "supervised_placement" })),
      ).toEqual(["v1"]);
      expect(
        label(await list("coord", { status: "approved", category: "supervised_placement" })),
      ).toEqual([]);
      expect(label(await list("coord", { status: "rejected", category: "other" }))).toEqual(["r1"]);
      expect(label(await list("coord", { status: "withdrawn", category: "other" }))).toEqual([
        "w1",
      ]);
      // Invalid category values are refused.
      for (const category of ["supervised placement", "Other", "OTHER", "others", ["other"]]) {
        await expect(
          svc.listReviewQueue(access("coord"), K, { status: "all", category }),
        ).rejects.toBeTruthy();
      }
    });

    it("assigned to me: the caller's effective reviewer entries only", async () => {
      expect(label(await list("trainerA", { assigned: "me" }))).toEqual(["s1", "s4"]);
      expect(label(await list("trainerB", { assigned: "me" }))).toEqual(["s2"]);
      expect(label(await list("coord", { assigned: "me" }))).toEqual([]);
      // (An ended trainer assignment no longer counts as "assigned": covered by Stage 10.4 tests.)
    });

    it("filters combine", async () => {
      expect(label(await list("trainerA", { assigned: "me", category: "classroom" }))).toEqual([
        "s1",
        "s4",
      ]);
      expect(label(await list("trainerA", { assigned: "me", category: "online" }))).toEqual([]);
      expect(
        label(
          await list("coord", {
            status: "all",
            category: "classroom",
            sort: "activity",
            dir: "desc",
          }),
        ),
      ).toEqual(["s4", "s1"]);
      expect(label(await list("trainerA", { status: "approved", assigned: "me" }))).toEqual([]);
    });
  });

  // ------------------------------------------------------------------ sorting
  describe("sorting", () => {
    it("activity date, both directions", async () => {
      expect(label(await list("coord", { sort: "activity" }))).toEqual(["s3", "s1", "s2", "s4"]);
      expect(label(await list("coord", { sort: "activity", dir: "desc" }))).toEqual([
        "s4",
        "s2",
        "s1",
        "s3",
      ]);
    });

    it("submission date, both directions", async () => {
      expect(label(await list("coord", { sort: "submitted", dir: "desc" }))).toEqual([
        "s4",
        "s3",
        "s2",
        "s1",
      ]);
    });

    it("category (display order), ties by submission time", async () => {
      expect(label(await list("coord", { sort: "category" }))).toEqual(["s1", "s4", "s2", "s3"]);
    });

    it("assigned reviewer by name; unassigned always last", async () => {
      expect(label(await list("coord", { sort: "reviewer" }))).toEqual(["s1", "s4", "s2", "s3"]);
      expect(label(await list("coord", { sort: "reviewer", dir: "desc" }))).toEqual([
        "s2",
        "s4",
        "s1",
        "s3",
      ]);
    });

    it("status (lifecycle order) with all statuses", async () => {
      const statuses = (
        await svc.listReviewQueue(access("coord"), K, { status: "all", sort: "status" })
      ).entries.map((e) => e.status);
      expect([...new Set(statuses)]).toEqual([
        "submitted",
        "approved",
        "rejected",
        "withdrawn",
        "revoked",
      ]);
    });

    it("stable: equal keys fall back to submission time, then id - same result every time", async () => {
      // Fixture: give s1 and s4 the same submission time and activity date.
      // Superuser only, this transaction only: triggers off so the fixture can set created_at.
      await q("BEGIN");
      try {
        await q("SET LOCAL session_replication_role = replica");
        await q("UPDATE hour_entries SET created_at = $2 WHERE id = ANY($1)", [
          [E.s1, E.s4],
          "2026-01-01T00:00:00Z",
        ]);
        await q("COMMIT");
      } catch (e) {
        await q("ROLLBACK");
        throw e;
      }
      const byId = [E.s1, E.s4].sort();
      const classroom = await list("coord", { category: "classroom", sort: "category" });
      expect(classroom).toEqual(byId);
      for (let i = 0; i < 3; i++) {
        expect(await list("coord", { category: "classroom", sort: "category" })).toEqual(byId);
      }
      expect(await list("coord", { category: "classroom", sort: "category", dir: "desc" })).toEqual(
        [...byId].reverse(),
      );
    });
  });

  // ------------------------------------------------------------------ validation and access
  describe("validation and permissions", () => {
    it("invalid filter values are refused before any query", async () => {
      const bad = [
        { status: "deleted" },
        { status: "SUBMITTED" },
        { category: "x" },
        { assigned: "you" },
        { assigned: "true" },
        { sort: "learner_email" },
        { sort: "activity; DROP TABLE hour_entries" },
        { dir: "up" },
        { page: 0 },
        { page: "abc" },
        { page: 1001 },
        { status: ["submitted", "approved"] },
        { assignedToMe: true }, // unknown keys are refused, not ignored
      ];
      for (const input of bad) {
        expect(svc.reviewQueueQuerySchema.safeParse(input).success, JSON.stringify(input)).toBe(
          false,
        );
        await expect(svc.listReviewQueue(access("coord"), K, input)).rejects.toBeTruthy();
      }
      expect(
        svc.reviewQueueQuerySchema.parse({
          status: "",
          category: "",
          assigned: "",
          sort: "",
          dir: "",
          page: "",
        }),
      ).toEqual({ status: "submitted", sort: "submitted", dir: "asc", page: 1, pageSize: 50 });
    });

    it("learners are refused; another organization and bad ids are not found", async () => {
      await expect(svc.listReviewQueue(access("l1"), K, {})).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(svc.listReviewQueue(access("ownerB"), K, {})).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(svc.listReviewQueue(access("owner"), randomUUID(), {})).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(svc.listReviewQueue(access("owner"), "nope", {})).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });

    it("listing does not grant reviewing: an unassigned assessor may see the queue but not decide", async () => {
      expect(label(await list("assessorX")).sort()).toEqual(["s1", "s2", "s3", "s4"]);
      as("assessorX");
      const fd = new FormData();
      expect(await actions.approveHoursAction(A.slug, E.s3, idle, fd)).toMatchObject({
        status: "error",
      });
      expect(
        (await q("SELECT status FROM hour_entries WHERE id = $1", [E.s3])).rows[0].status,
      ).toBe("submitted");
    });

    it("the review page data uses the same filters and keeps whole-cohort totals", async () => {
      const all = await views.getHoursReviewData(access("coord"), K);
      const filtered = await views.getHoursReviewData(access("coord"), K, {
        status: "all",
        category: "online",
      });
      expect(label(filtered.queue.map((e) => e.id))).toEqual(["s2", "s3"]);
      expect(filtered.query).toMatchObject({ status: "all", category: "online" });
      expect(filtered.cohortTotals).toEqual(all.cohortTotals);
      // 4 submitted x 30 = 120 pending; a1 (30) approved; v1 revoked does not count.
      expect(all.cohortTotals).toEqual({ approvedMinutes: 30, pendingMinutes: 120 });
    });
  });

  // ------------------------------------------------------------------ paging
  describe("paging (in the database)", () => {
    it("50 per page; pages join up exactly in the deterministic order", async () => {
      // Fixture: 60 submitted entries in their own cohort (superuser; the guard still runs).
      await q("BEGIN");
      try {
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          U.l1.id,
          A.id,
        ]);
        await q(
          `INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date, minutes, description)
           SELECT $1, $2, $3, current_date - (g % 20), 10, 'Paging ' || g FROM generate_series(1, 60) g`,
          [A.id, ENR.l1k3, U.l1.id],
        );
        await q("COMMIT");
      } catch (e) {
        await q("ROLLBACK");
        throw e;
      }
      const expected = (
        await q(
          `SELECT id FROM hour_entries WHERE enrollment_id = $1 AND status = 'submitted'
            ORDER BY activity_date DESC, created_at DESC, id DESC`,
          [ENR.l1k3],
        )
      ).rows.map((r) => r.id);
      const p1 = await svc.listReviewQueue(access("coord"), K3, { sort: "activity", dir: "desc" });
      const p2 = await svc.listReviewQueue(access("coord"), K3, {
        sort: "activity",
        dir: "desc",
        page: "2",
      });
      expect(p1.entries).toHaveLength(svc.REVIEW_QUEUE_PAGE_SIZE);
      expect(p1.hasNext).toBe(true);
      expect(p2.entries).toHaveLength(10);
      expect(p2.hasNext).toBe(false);
      expect([...p1.entries, ...p2.entries].map((e) => e.id)).toEqual(expected);
    }, 30_000);
  });

  // ------------------------------------------------------- individual decisions and messages
  describe("individual approvals and rejections, with clear messages", () => {
    it("approve one entry: a clear message; a second click is refused and not audited twice", async () => {
      as("trainerA");
      const fd = new FormData();
      expect(await actions.approveHoursAction(A.slug, E.s1, idle, fd)).toEqual({
        status: "success",
        message: "Approved 30m for T108 l1. These hours now count toward progress.",
      });
      expect(await actions.approveHoursAction(A.slug, E.s1, idle, fd)).toEqual({
        status: "error",
        message: STALE,
      });
      expect(await actions.rejectHoursAction(A.slug, E.s1, idle, fd)).toMatchObject({
        status: "error",
      });
      const audits = await q(
        "SELECT action FROM audit_events WHERE target_id = $1 AND action IN ('hours.approved', 'hours.rejected')",
        [E.s1],
      );
      expect(audits.rows.map((r) => r.action)).toEqual(["hours.approved"]);
    });

    it("reject one entry: a reason is required; a clear message", async () => {
      as("coord");
      const empty = new FormData();
      empty.set("note", "   ");
      expect(await actions.rejectHoursAction(A.slug, E.s2, idle, empty)).toMatchObject({
        status: "error",
        fieldErrors: { note: "Please give a reason." },
      });
      const fd = new FormData();
      fd.set("note", "Outside the cohort");
      expect(await actions.rejectHoursAction(A.slug, E.s2, idle, fd)).toEqual({
        status: "success",
        message: "Rejected 30m for T108 l2. The learner can see your reason.",
      });
      // The other entries were not touched: decisions are one entry at a time.
      expect(label(await list("coord"))).toEqual(expect.arrayContaining(["s3", "s4"]));
      expect((await list("coord")).includes(E.s2)).toBe(false);
    });

    it("revocation and learner actions: clear messages", async () => {
      as("coord");
      const reason = new FormData();
      reason.set("reason", "Wrong cohort");
      expect(await actions.revokeApprovalAction(A.slug, E.s1, idle, reason)).toEqual({
        status: "success",
        message:
          "Approval revoked for T108 l1 (30m). These hours no longer count; the entry stays in the history.",
      });
      expect(await actions.revokeApprovalAction(A.slug, E.s1, idle, reason)).toEqual({
        status: "error",
        message:
          "Only approved hours can be revoked. This entry may already have been revoked - refresh the page to see its current status.",
      });
      as("l2");
      const log = new FormData();
      log.set("activityDate", day(-1));
      log.set("minutes", "95");
      log.set("description", "Message check");
      expect(await actions.logHoursAction(A.slug, ENR.l2, idle, log)).toEqual({
        status: "success",
        message: "Submitted 1h 35m for review. You can edit or withdraw it until it is reviewed.",
      });
      // Editing a decided entry: the friendly "already reviewed" message, no database wording.
      const edit = new FormData();
      edit.set("minutes", "10");
      const res = await actions.editHoursAction(A.slug, E.r1, idle, edit);
      expect(res).toEqual({ status: "error", message: STALE });
    });

    it("no bulk approval or rejection exists (actions, API routes)", () => {
      const names = Object.keys(actions);
      expect(names.filter((n) => /bulk|batch|many|multiple|all/i.test(n))).toEqual([]);
      // Each decision action takes exactly one entry: (slug, entryId, previousState, formData).
      for (const fn of [
        actions.approveHoursAction,
        actions.rejectHoursAction,
        actions.revokeApprovalAction,
      ]) {
        expect(fn.length).toBe(4);
      }
      const apiRoot = path.join(process.cwd(), "src", "app", "api");
      const walk = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
          d.isDirectory() ? [d.name, ...walk(path.join(dir, d.name))] : [],
        );
      expect(walk(apiRoot).filter((n) => /bulk|batch/i.test(n))).toEqual([]);
      const hoursDir = path.join(apiRoot, "v1", "orgs", "[slug]", "hours");
      expect(readdirSync(hoursDir)).toEqual(["[entryId]"]);
    });
  });

  // ------------------------------------------- API: GET /cohorts/{cohortId}/hours (Stage 10.8)
  // These run after the tests above, so expectations are read from the database (same order
  // rules) instead of being hard-coded. K3 holds 60 submitted entries from the paging test.
  describe("API: cohort hours with filters, sorting and database paging", () => {
    const DEFAULT_ORDER = "h.created_at ASC, h.id ASC";

    it("keeps the earlier response: `data` is the entry list; `meta` adds paging details", async () => {
      const res = await queue("coord", K);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.data)).toBe(true);
      expect(res.body.data.map((h: { id: string }) => h.id)).toEqual(
        await expected(K, "h.status = 'submitted'", DEFAULT_ORDER),
      );
      expect(Object.keys(res.body.data[0])).toEqual(
        expect.arrayContaining(["id", "status", "category", "minutes", "learner", "reviewer"]),
      );
      expect(res.body.meta).toEqual({ page: 1, pageSize: 50, hasNext: false, hasPrevious: false });
    });

    it("pagination without filters: never more than one page in memory, pages join up exactly", async () => {
      const all = await expected(K3, "h.status = 'submitted'", DEFAULT_ORDER);
      expect(all.length).toBe(60);
      // Default page size 50: two pages.
      const p1 = await queue("coord", K3);
      expect(p1.body.data).toHaveLength(50);
      expect(p1.body.meta).toEqual({ page: 1, pageSize: 50, hasNext: true, hasPrevious: false });
      const p2 = await queue("coord", K3, "?page=2");
      expect(p2.body.data).toHaveLength(10);
      expect(p2.body.meta).toEqual({ page: 2, pageSize: 50, hasNext: false, hasPrevious: true });
      // Small pages: no duplicates, nothing missing, same order.
      const pages = await allPages("coord", K3, "status=submitted", 7);
      expect(pages).toEqual(all);
      expect(new Set(pages).size).toBe(pages.length);
      // Past the end: an empty page, no next.
      const beyond = await queue("coord", K3, "?page=20&pageSize=7");
      expect(beyond.body.data).toEqual([]);
      expect(beyond.body.meta).toMatchObject({ hasNext: false, hasPrevious: true });
    }, 30_000);

    it("pagination with status, category and combined filters", async () => {
      expect(await allPages("coord", K, "status=all", 2)).toEqual(
        await expected(K, "true", DEFAULT_ORDER),
      );
      expect(await allPages("coord", K, "status=all&category=classroom", 1)).toEqual(
        await expected(K, "h.category = 'classroom'", DEFAULT_ORDER),
      );
      expect(await allPages("coord", K, "status=all&category=other", 1)).toEqual(
        await expected(K, "h.category = 'other'", DEFAULT_ORDER),
      );
      expect(await allPages("coord", K, "status=rejected&category=other", 1)).toEqual(
        await expected(K, "h.status = 'rejected' AND h.category = 'other'", DEFAULT_ORDER),
      );
      expect(await allPages("trainerA", K, "status=all&assigned=me&category=classroom", 1)).toEqual(
        await expected(
          K,
          `h.category = 'classroom' AND h.assigned_reviewer_user_id = '${U.trainerA.id}'`,
          DEFAULT_ORDER,
        ),
      );
    });

    it("sorting combined with pagination (database order, stable tie-breakers)", async () => {
      expect(await allPages("coord", K, "status=all&sort=activity&dir=desc", 3)).toEqual(
        await expected(K, "true", "h.activity_date DESC, h.created_at DESC, h.id DESC"),
      );
      expect(await allPages("coord", K, "status=all&sort=category", 3)).toEqual(
        await expected(K, "true", "h.category ASC, h.created_at ASC, h.id ASC"),
      );
      expect(await allPages("coord", K, "status=all&sort=status&dir=desc", 2)).toEqual(
        await expected(K, "true", "h.status DESC, h.created_at DESC, h.id DESC"),
      );
      expect(await allPages("coord", K3, "sort=activity&dir=asc", 9)).toEqual(
        await expected(
          K3,
          "h.status = 'submitted'",
          "h.activity_date ASC, h.created_at ASC, h.id ASC",
        ),
      );
    }, 30_000);

    it("invalid page, page size, filter and sort values are refused (400); the maximum page size is enforced", async () => {
      for (const qs of [
        "?page=0",
        "?page=-1",
        "?page=abc",
        "?page=1.5",
        "?page=1001",
        "?pageSize=0",
        "?pageSize=101",
        "?pageSize=10000",
        "?pageSize=abc",
        "?pageSize=2.5",
        "?status=deleted",
        "?category=lunch",
        "?sort=learner_email",
        "?sortBy=activity",
        "?dir=up",
        "?assigned=you",
        "?page=1&page=2",
        "?reviewerUserId=" + U.trainerA.id,
        "?userId=" + U.trainerA.id,
      ]) {
        expect((await queue("coord", K, qs)).status, qs).toBe(400);
      }
      const max = await queue("coord", K3, "?pageSize=100");
      expect(max.status).toBe(200);
      expect(max.body.data).toHaveLength(60);
      expect(max.body.meta).toMatchObject({ pageSize: 100, hasNext: false });
    });

    it("permissions: learners 403; another organization's cohort 404; assessors may list", async () => {
      expect((await queue("l1", K)).status).toBe(403);
      expect((await queue("l1", K, "?status=all&pageSize=100")).status).toBe(403);
      expect((await queue("ownerB", K)).status).toBe(404);
      expect((await queue("ownerB", K, "?status=all&page=1&pageSize=100")).status).toBe(404);
      expect((await queue("coord", randomUUID())).status).toBe(404);
      // Assessors keep the existing (deliberate) rule: they may view any cohort's queue.
      expect((await queue("assessorX", K)).status).toBe(200);
      // "Assigned to me" is always the signed-in user - there is no way to name someone else.
      const mine = await queue("trainerB", K, "?status=all&assigned=me&pageSize=100");
      expect(
        mine.body.data.every(
          (h: { reviewer: { id: string } | null }) => h.reviewer?.id === U.trainerB.id,
        ),
      ).toBe(true);
    });
  });

  // ------------------------------------------------------- simultaneous decisions (Stage 10.8)
  describe("simultaneous decisions on one entry: exactly one wins, one audit event", () => {
    const newEntry = async () =>
      (
        await svc.logHours(actor("l1"), ENR.l1, {
          activityDate: day(-1),
          minutes: 15,
          description: "Race",
        })
      ).id;
    const decisions = async (id: string) =>
      (
        await q(
          "SELECT action, actor_user_id FROM audit_events WHERE target_id = $1 AND action IN ('hours.approved', 'hours.rejected')",
          [id],
        )
      ).rows;

    /**
     * Two real database connections as the app role: the first decides and keeps its transaction
     * open; the second tries while the first still holds the entry's row lock, and must WAIT.
     */
    async function lockedRace(
      first: { who: Who; decision: "approved" | "rejected" },
      second: { who: Who; decision: "approved" | "rejected" },
    ) {
      const id = await newEntry();
      const c1 = new pg.Client({ connectionString: TEST_DB.app });
      const c2 = new pg.Client({ connectionString: TEST_DB.app });
      await Promise.all([c1.connect(), c2.connect()]);
      const decide = async (c: pg.Client, who: Who, decision: string) => {
        await c.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U[who].id, A.id],
        );
        return c.query("SELECT app.hours_review($1, $2, $3::public.hour_entry_status, $4) AS id", [
          A.id,
          id,
          decision,
          decision === "rejected" ? "Not training" : null,
        ]);
      };
      try {
        await c1.query("BEGIN");
        await decide(c1, first.who, first.decision);
        const pid2 = (await c2.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        await c2.query("BEGIN");
        const pending = decide(c2, second.who, second.decision).then(
          () => null,
          (e: Error) => e.message,
        );
        let waited = false;
        for (let i = 0; i < 100 && !waited; i++) {
          const w = await q(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
            [pid2],
          );
          waited = w.rows[0].n === 1;
          if (!waited) await new Promise((r) => setTimeout(r, 20));
        }
        await c1.query("COMMIT");
        const secondError = await pending;
        await c2.query("ROLLBACK");
        return { id, waited, secondError };
      } finally {
        await Promise.all([c1.end(), c2.end()]);
      }
    }

    it("two simultaneous APPROVALS (database, row lock held): one approval, one audit event", async () => {
      const r = await lockedRace(
        { who: "coord", decision: "approved" },
        { who: "owner", decision: "approved" },
      );
      expect(r.waited).toBe(true);
      expect(r.secondError).toBe("Only submitted hour entries can be changed");
      expect(await decisions(r.id)).toEqual([
        { action: "hours.approved", actor_user_id: U.coord.id },
      ]);
      expect(
        (await q("SELECT status, reviewed_by_user_id FROM hour_entries WHERE id = $1", [r.id]))
          .rows[0],
      ).toEqual({
        status: "approved",
        reviewed_by_user_id: U.coord.id,
      });
    }, 20_000);

    it("two simultaneous REJECTIONS (database, row lock held): one rejection, one audit event", async () => {
      const r = await lockedRace(
        { who: "trainerA", decision: "rejected" },
        { who: "coord", decision: "rejected" },
      );
      expect(r.waited).toBe(true);
      expect(r.secondError).toBe("Only submitted hour entries can be changed");
      expect(await decisions(r.id)).toEqual([
        { action: "hours.rejected", actor_user_id: U.trainerA.id },
      ]);
    }, 20_000);

    it("two simultaneous approvals / rejections through the API: one 200, one 422, one event", async () => {
      for (const [first, second] of [
        ["approve", "approve"],
        ["reject", "reject"],
      ] as const) {
        for (let round = 0; round < 3; round++) {
          const id = await newEntry();
          const call = (route: "approve" | "reject", who: Who) =>
            api(
              route,
              "POST",
              who,
              { entryId: id },
              "",
              route === "reject" ? { note: "Not training" } : {},
            );
          const results = await Promise.all([call(first, "coord"), call(second, "owner")]);
          expect(results.map((x) => x.status).sort()).toEqual([200, 422]);
          const refused = results.find((x) => x.status === 422)!;
          expect(refused.body.error.message).toBe(STALE);
          expect(await decisions(id)).toHaveLength(1);
        }
      }
    }, 30_000);
  });
});
