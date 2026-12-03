import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, USERS, hasTestDatabase } from "./test-db";

/**
 * Hour-entry API end to end (Stage 6.7): real route handlers, apiRoute, services, definer
 * functions and the real test database as the restricted app role. Own users and organizations.
 */
describe.skipIf(!hasTestDatabase)("hour entries API (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let routes: Record<string, Record<string, Handler>>;
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let today: string;
  const addDays = (d: string, n: number) => {
    const x = new Date(`${d}T00:00:00Z`);
    x.setUTCDate(x.getUTCDate() + n);
    return x.toISOString().slice(0, 10);
  };

  const run = randomUUID().slice(0, 6);
  const mkUser = (label: string) => {
    const sub = `t67api-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `API ${label}` };
  };
  type User = ReturnType<typeof mkUser>;
  const STAFF = ["owner", "admin", "coordinator", "assessor"] as const;
  const U = Object.fromEntries(STAFF.map((r) => [r, mkUser(r)])) as Record<
    (typeof STAFF)[number],
    User
  >;
  const LEARNERS = Array.from({ length: 10 }, (_, i) => mkUser(`learner${i}`));
  const B_COORD = mkUser("b-coord");
  const B_LEARNER = mkUser("b-learner");
  const S_COORD = mkUser("s-coord");
  const S_LEARNER = mkUser("s-learner");
  const ALL = [...Object.values(U), ...LEARNERS, B_COORD, B_LEARNER, S_COORD, S_LEARNER];

  const A = { id: randomUUID(), slug: `t67api-${run}-a` };
  const B = { id: randomUUID(), slug: `t67api-${run}-b` };
  const S = { id: randomUUID(), slug: `t67api-${run}-s` }; // suspended after setup
  const COHORT = { a: randomUUID(), b: randomUUID(), s: randomUUID() };
  const ENR: Record<string, string> = {}; // user id -> enrollment id
  let bEntry: string;
  let sEntry: string;

  /** Parsed JSON. Loosely typed on purpose: the tests check its shape explicitly. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Json = Record<string, any>;

  async function call(
    route: string,
    method: string,
    o: {
      as: User | typeof USERS.pat | null;
      slug?: string;
      params?: Record<string, string>;
      query?: string;
      body?: unknown;
    },
  ) {
    const handler = routes[route][method];
    const headers = new Headers();
    if (o.as) {
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({
          user: { sub: o.as.sub, email: o.as.email, name: o.as.name, dbUserId: o.as.id },
        }),
      );
      headers.set("cookie", `ct_session=${cookies.ct_session}`);
    }
    if (o.body !== undefined) headers.set("content-type", "application/json");
    const req = new NextRequest(`http://localhost:3000/api/v1/x${o.query ?? ""}`, {
      method,
      headers,
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    const res = await handler(req, {
      params: Promise.resolve({ slug: o.slug ?? A.slug, ...(o.params ?? {}) }),
    });
    return { status: res.status, body: (await res.json()) as Json };
  }
  const logHours = (as: User, enrollmentId: string, body: unknown, slug?: string) =>
    call("myHours", "POST", { as, slug, params: { enrollmentId }, body });
  const myHours = (as: User, enrollmentId: string, slug?: string) =>
    call("myHours", "GET", { as, slug, params: { enrollmentId } });
  const edit = (as: User, entryId: string, body: unknown) =>
    call("myEntry", "PATCH", { as, params: { entryId }, body });
  const withdraw = (as: User, entryId: string, slug?: string) =>
    call("myWithdraw", "POST", { as, slug, params: { entryId } });
  const approve = (as: User, entryId: string, body: unknown = {}, slug?: string) =>
    call("approve", "POST", { as, slug, params: { entryId }, body });
  const reject = (as: User, entryId: string, body: unknown, slug?: string) =>
    call("reject", "POST", { as, slug, params: { entryId }, body });
  const entryOf = (as: User, entryId: string, slug?: string) =>
    call("entry", "GET", { as, slug, params: { entryId } });
  const good = (minutes = 60) => ({
    activityDate: today,
    minutes,
    description: "Supervised medication round",
  });

  const audit = async (targetId: string) =>
    (
      await admin.query(
        "SELECT action, actor_user_id, details FROM audit_events WHERE target_id = $1 ORDER BY created_at, action",
        [targetId],
      )
    ).rows;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    routes = {
      myHours: await import("@/app/api/v1/orgs/[slug]/my/enrollments/[enrollmentId]/hours/route"),
      myEntry: await import("@/app/api/v1/orgs/[slug]/my/hours/[entryId]/route"),
      myWithdraw: await import("@/app/api/v1/orgs/[slug]/my/hours/[entryId]/withdraw/route"),
      enrollmentHours:
        await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/hours/route"),
      cohortHours: await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/hours/route"),
      entry: await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/route"),
      approve: await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/approve/route"),
      reject: await import("@/app/api/v1/orgs/[slug]/hours/[entryId]/reject/route"),
      enrol: await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/enrollments/route"),
    } as unknown as Record<string, Record<string, Handler>>;
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    today = (await admin.query("SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS d")).rows[0].d;

    for (const u of ALL) {
      await admin.query("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    for (const o of [A, B, S]) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'API Org',$3)",
        [o.id, o.slug, U.owner.id],
      );
    }
    const member = (o: { id: string }, u: { id: string }, role: string) =>
      admin.query("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        u.id,
        role,
      ]);
    for (const r of STAFF) await member(A, U[r], r);
    for (const l of LEARNERS) await member(A, l, "learner");
    await member(B, U.owner, "owner");
    await member(B, B_COORD, "coordinator");
    await member(B, B_LEARNER, "learner");
    await member(S, U.owner, "owner");
    await member(S, S_COORD, "coordinator");
    await member(S, S_LEARNER, "learner");
    for (const [o, cohortId] of [
      [A, COHORT.a],
      [B, COHORT.b],
      [S, COHORT.s],
    ] as const) {
      const programId = randomUUID();
      await admin.query(
        "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,'Program',$3)",
        [programId, o.id, U.owner.id],
      );
      await admin.query(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'Cohort',$4,$5,'active')`,
        [cohortId, o.id, programId, addDays(today, -30), addDays(today, 30)],
      );
    }
    const enrolVia = async (as: User, cohortId: string, learner: User, slug = A.slug) => {
      const res = await call("enrol", "POST", {
        as,
        slug,
        params: { cohortId },
        body: { userId: learner.id },
      });
      expect(res.status).toBe(201);
      ENR[learner.id] = res.body.data.id;
    };
    for (const l of LEARNERS) await enrolVia(U.coordinator, COHORT.a, l);
    // Stage 10.3: assessors review only as active trainers of the cohort.
    await admin.query(
      "INSERT INTO cohort_trainers (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)",
      [A.id, COHORT.a, U.assessor.id],
    );
    await enrolVia(B_COORD, COHORT.b, B_LEARNER, B.slug);
    await enrolVia(S_COORD, COHORT.s, S_LEARNER, S.slug);
    bEntry = (await logHours(B_LEARNER, ENR[B_LEARNER.id], good(), B.slug)).body.data.id;
    sEntry = (await logHours(S_LEARNER, ENR[S_LEARNER.id], good(), S.slug)).body.data.id;
    await admin.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [S.id]);
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, S.id]]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [ALL.map((u) => u.id)]);
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------ learners

  describe("learners", () => {
    it("log hours: 201 with the public fields; audit without the description", async () => {
      const l = LEARNERS[0];
      const res = await logHours(l, ENR[l.id], good(90));
      expect(res.status).toBe(201);
      const e = res.body.data;
      expect(Object.keys(e).sort()).toEqual(
        [
          "activityDate",
          "assignedReviewerUserId",
          "category",
          "description",
          "enrollmentId",
          "id",
          "learnerUserId",
          "minutes",
          "reviewNote",
          "revocationReason",
          "revokedAt",
          "revokedByUserId",
          "reviewedAt",
          "reviewedByUserId",
          "status",
          "submittedAt",
          "updatedAt",
          "withdrawnAt",
        ].sort(),
      );
      expect(e).toMatchObject({
        status: "submitted",
        minutes: 90,
        activityDate: today,
        learnerUserId: l.id,
      });
      const events = await audit(e.id);
      expect(events).toEqual([
        {
          action: "hours.submitted",
          actor_user_id: l.id,
          details: {
            entryId: e.id,
            enrollmentId: ENR[l.id],
            learnerUserId: l.id,
            minutes: 90,
            category: "other",
            reviewerUserId: null,
          },
        },
      ]);
      expect(JSON.stringify(events)).not.toContain("medication");
    });

    it("totals: approvedMinutes = approved only, pendingMinutes = submitted only", async () => {
      const l = LEARNERS[1];
      const ids: string[] = [];
      for (const m of [30, 45, 60, 15])
        ids.push((await logHours(l, ENR[l.id], good(m))).body.data.id);
      await approve(U.assessor, ids[0]); // 30 approved
      await reject(U.assessor, ids[1], { note: "Not training time" }); // 45 rejected
      await withdraw(l, ids[2]); // 60 withdrawn
      // 15 stays submitted
      const mine = await myHours(l, ENR[l.id]);
      expect(mine.status).toBe(200);
      expect(mine.body.data.totals).toEqual({ approvedMinutes: 30, pendingMinutes: 15 });
      const staff = await call("enrollmentHours", "GET", {
        as: U.coordinator,
        params: { enrollmentId: ENR[l.id] },
      });
      expect(staff.body.data.totals).toEqual({ approvedMinutes: 30, pendingMinutes: 15 });
      // The learner sees the reason on their own rejected entry.
      const rejected = mine.body.data.entries.find((e: Json) => e.id === ids[1]);
      expect(rejected).toMatchObject({ status: "rejected", reviewNote: "Not training time" });
    });

    it("edit and withdraw own submitted entries; 422 once reviewed; 404 for someone else's", async () => {
      const l = LEARNERS[2];
      const id = (await logHours(l, ENR[l.id], good())).body.data.id;
      const res = await edit(l, id, { minutes: 75, description: "Corrected" });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        minutes: 75,
        description: "Corrected",
        status: "submitted",
      });
      expect((await audit(id)).find((e) => e.action === "hours.updated")?.details).toEqual({
        entryId: id,
        enrollmentId: ENR[l.id],
        learnerUserId: l.id,
        minutes: 75,
        category: "other",
        fields: ["minutes", "description"],
      });
      expect((await edit(LEARNERS[3], id, { minutes: 5 })).status).toBe(404); // not theirs
      await approve(U.coordinator, id);
      const late = await edit(l, id, { minutes: 5 });
      expect(late.status).toBe(422);
      expect(late.body.error.message).toBe(
        "This entry has already been reviewed or withdrawn, so it can no longer be changed. Refresh the page to see its current status.",
      );
      expect((await withdraw(l, id)).status).toBe(422);
    });

    it.each([
      ["minutes 0", { ...{ activityDate: "", minutes: 0, description: "x" } }],
      ["minutes 721", { activityDate: "", minutes: 721, description: "x" }],
      ["fractional minutes", { activityDate: "", minutes: 1.5, description: "x" }],
      ["blank description", { activityDate: "", minutes: 30, description: "   " }],
      ["unknown field", { activityDate: "", minutes: 30, description: "x", status: "approved" }],
      ["bad date", { activityDate: "29/11/2026", minutes: 30, description: "x" }],
    ])("invalid input (%s) -> 400", async (_label, body) => {
      const l = LEARNERS[4];
      const res = await logHours(l, ENR[l.id], {
        ...body,
        activityDate: body.activityDate || today,
      });
      expect(res.status).toBe(400);
    });

    it("date outside the rule -> 422 on the field; another learner's enrollment -> 404", async () => {
      const l = LEARNERS[4];
      const far = await logHours(l, ENR[l.id], { ...good(), activityDate: addDays(today, 2) });
      expect(far.status).toBe(422);
      expect(far.body.error.fieldErrors).toEqual({
        activityDate: "The activity date must be within the cohort dates and not in the future.",
      });
      expect(
        (await logHours(l, ENR[l.id], { ...good(), activityDate: addDays(today, 1) })).status,
      ).toBe(201);
      expect((await logHours(l, ENR[LEARNERS[5].id], good())).status).toBe(404);
      expect((await myHours(l, ENR[LEARNERS[5].id])).status).toBe(404);
    });

    it("staff cannot use the learner endpoints", async () => {
      expect((await logHours(U.coordinator, ENR[LEARNERS[0].id], good())).status).toBe(403);
      expect((await myHours(U.coordinator, ENR[LEARNERS[0].id])).status).toBe(403);
    });
  });

  // ------------------------------------------------------------------ staff

  describe("staff", () => {
    it.each(STAFF)("%s can view and review (all four roles have hours:approve)", async (role) => {
      const l = LEARNERS[5];
      const id = (await logHours(l, ENR[l.id], good())).body.data.id;
      expect((await entryOf(U[role], id)).status).toBe(200);
      const queue = await call("cohortHours", "GET", {
        as: U[role],
        params: { cohortId: COHORT.a },
      });
      expect(queue.status).toBe(200);
      expect(queue.body.data.map((e: Json) => e.id)).toContain(id);
      const res = await approve(U[role], id, { note: "Looks right" });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        status: "approved",
        reviewNote: "Looks right",
        reviewedByUserId: U[role].id,
        learner: { id: l.id, name: l.name },
      });
    });

    it("learners cannot review or use the staff views", async () => {
      const id = (await logHours(LEARNERS[6], ENR[LEARNERS[6].id], good())).body.data.id;
      for (const res of [
        await approve(LEARNERS[7], id),
        await reject(LEARNERS[7], id, { note: "x" }),
        await entryOf(LEARNERS[7], id),
        await call("cohortHours", "GET", { as: LEARNERS[7], params: { cohortId: COHORT.a } }),
        await call("enrollmentHours", "GET", {
          as: LEARNERS[7],
          params: { enrollmentId: ENR[LEARNERS[6].id] },
        }),
      ]) {
        expect(res.status).toBe(403);
      }
    });

    it("reject needs a reason (400); audit has no note text", async () => {
      const id = (await logHours(LEARNERS[6], ENR[LEARNERS[6].id], good())).body.data.id;
      expect((await reject(U.admin, id, {})).status).toBe(400);
      expect((await reject(U.admin, id, { note: "   " })).status).toBe(400);
      const res = await reject(U.admin, id, { note: "Duplicate of yesterday" });
      expect(res.status).toBe(200);
      const events = await audit(id);
      expect(events.map((e) => e.action)).toEqual(["hours.submitted", "hours.rejected"]);
      expect(events[1].details).toMatchObject({ from: "submitted", to: "rejected", minutes: 60 });
      expect(JSON.stringify(events)).not.toContain("Duplicate");
      expect((await approve(U.admin, id)).status).toBe(422); // final
    });

    it("a learner promoted to assessor cannot review their own hours (403)", async () => {
      const l = LEARNERS[8];
      const id = (await logHours(l, ENR[l.id], good())).body.data.id;
      await admin.query(
        "UPDATE memberships SET role = 'assessor' WHERE organization_id = $1 AND user_id = $2",
        [A.id, l.id],
      );
      for (const res of [await approve(l, id), await reject(l, id, { note: "x" })]) {
        expect(res.status).toBe(403);
        expect(res.body.error.message).toBe("You cannot review your own hours.");
      }
      expect((await entryOf(U.owner, id)).body.data.status).toBe("submitted");
    });

    it("another organization's entry / enrollment / cohort behaves exactly like an unknown id (404)", async () => {
      const foreign = await entryOf(U.owner, bEntry);
      const unknown = await entryOf(U.owner, randomUUID());
      expect(foreign.status).toBe(404);
      expect({ ...foreign.body.error, requestId: 0 }).toEqual({
        ...unknown.body.error,
        requestId: 0,
      });
      expect((await approve(U.owner, bEntry)).status).toBe(404);
      expect(
        (
          await call("enrollmentHours", "GET", {
            as: U.owner,
            params: { enrollmentId: ENR[B_LEARNER.id] },
          })
        ).status,
      ).toBe(404);
      expect(
        (await call("cohortHours", "GET", { as: U.owner, params: { cohortId: COHORT.b } })).status,
      ).toBe(404);
      expect(
        (await admin.query("SELECT status FROM hour_entries WHERE id = $1", [bEntry])).rows[0]
          .status,
      ).toBe("submitted");
      expect((await entryOf(U.owner, "not-a-uuid")).status).toBe(400);
    });

    it("pending entries stay reviewable after the enrollment is withdrawn", async () => {
      const l = LEARNERS[9];
      const id = (await logHours(l, ENR[l.id], good())).body.data.id;
      // Staff withdraw the enrollment through the real Stage 6.6 endpoint.
      routes.enrollmentWithdraw =
        (await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/withdraw/route")) as unknown as Record<
          string,
          Handler
        >;
      const w = await call("enrollmentWithdraw", "POST", {
        as: U.coordinator,
        params: { enrollmentId: ENR[l.id] },
        body: {},
      });
      expect(w.status).toBe(200);
      expect(w.body.data.status).toBe("withdrawn");
      // The pending entry is untouched (decision 5).
      expect((await entryOf(U.owner, id)).body.data.status).toBe("submitted");
      expect((await logHours(l, ENR[l.id], good())).status).toBe(422); // no new hours
      const mine = await myHours(l, ENR[l.id]);
      expect(mine.status).toBe(200); // read-only history
      expect((await edit(l, id, { minutes: 5 })).status).toBe(422);
      expect((await approve(U.assessor, id)).status).toBe(200); // still reviewable
    });
  });

  // ------------------------------------------------------- suspended, concurrency

  it.each<[string, () => Promise<{ status: number }>]>([
    ["learner log", () => logHours(S_LEARNER, ENR[S_LEARNER.id], good(), S.slug)],
    ["learner list", () => myHours(S_LEARNER, ENR[S_LEARNER.id], S.slug)],
    ["learner withdraw", () => withdraw(S_LEARNER, sEntry, S.slug)],
    ["staff approve", () => approve(S_COORD, sEntry, {}, S.slug)],
    ["staff reject", () => reject(S_COORD, sEntry, { note: "x" }, S.slug)],
    ["staff view", () => entryOf(S_COORD, sEntry, S.slug)],
  ])("suspended organization: %s -> 403", async (_label, request) => {
    expect((await request()).status).toBe(403);
  });

  it("two staff reviewing at once: exactly one succeeds, the other 422, one review event", async () => {
    for (let round = 0; round < 3; round++) {
      const l = LEARNERS[3];
      const id = (await logHours(l, ENR[l.id], good())).body.data.id;
      const results = await Promise.all([
        approve(U.coordinator, id),
        reject(U.admin, id, { note: "No" }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
      const reviews = (await audit(id)).filter((e) => e.action !== "hours.submitted");
      expect(reviews).toHaveLength(1);
    }
  });
});
