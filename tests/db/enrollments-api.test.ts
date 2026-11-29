import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, USERS, hasTestDatabase } from "./test-db";

/**
 * Enrollment API end to end (Stage 6.6): real route handlers, apiRoute, services and the real
 * test database as the restricted app role. Own users and organizations only.
 */
describe.skipIf(!hasTestDatabase)("enrollments API (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let routes: Record<string, Record<string, Handler>>;
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mkUser = (label: string) => {
    const sub = `t66api-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `API ${label}` };
  };
  type User = ReturnType<typeof mkUser>;
  const STAFF = ["owner", "admin", "coordinator", "assessor"] as const;
  const U = Object.fromEntries(STAFF.map((r) => [r, mkUser(r)])) as Record<
    (typeof STAFF)[number],
    User
  >;
  const LEARNERS = Array.from({ length: 12 }, (_, i) => mkUser(`learner${i}`));
  const OUTSIDER = mkUser("outsider");
  const B_COORD = mkUser("b-coord");
  const B_LEARNER = mkUser("b-learner");
  const S_COORD = mkUser("s-coord"); // staff of the suspended organization
  const S_LEARNER = mkUser("s-learner");
  const ALL = [...Object.values(U), ...LEARNERS, OUTSIDER, B_COORD, B_LEARNER, S_COORD, S_LEARNER];

  const A = { id: randomUUID(), slug: `t66api-${run}-a` };
  const B = { id: randomUUID(), slug: `t66api-${run}-b` };
  const S = { id: randomUUID(), slug: `t66api-${run}-s` }; // suspended after setup
  const S_PROGRAM = randomUUID();
  const S_COHORT = randomUUID();
  const P = { a: randomUUID(), archived: randomUUID(), b: randomUUID() };
  const C = {
    open: randomUUID(),
    second: randomUUID(),
    done: randomUUID(),
    underArchived: randomUUID(),
    b: randomUUID(),
  };
  let bEnrollment: string;
  let sEnrollment: string;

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
  const list = (as: User | null, cohortId: string, query?: string, slug?: string) =>
    call("cohortEnrollments", "GET", { as, params: { cohortId }, query, slug });
  const enrol = (
    as: User | typeof USERS.pat | null,
    cohortId: string,
    userId: string,
    slug?: string,
  ) => call("cohortEnrollments", "POST", { as, params: { cohortId }, body: { userId }, slug });
  const getOne = (as: User | null, enrollmentId: string) =>
    call("enrollment", "GET", { as, params: { enrollmentId } });
  const withdraw = (as: User | null, enrollmentId: string, body: unknown = {}) =>
    call("withdraw", "POST", { as, params: { enrollmentId }, body });
  const complete = (as: User | null, enrollmentId: string) =>
    call("complete", "POST", { as, params: { enrollmentId } });
  const mine = (as: User | null, slug?: string) => call("mine", "GET", { as, slug });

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
      cohortEnrollments:
        await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/enrollments/route"),
      enrollment: await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/route"),
      withdraw: await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/withdraw/route"),
      complete: await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/complete/route"),
      mine: await import("@/app/api/v1/orgs/[slug]/my/enrollments/route"),
    } as unknown as Record<string, Record<string, Handler>>;
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    for (const u of ALL) {
      await admin.query("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    for (const o of [A, B]) {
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
    for (const [id, o, name] of [
      [P.a, A, "Program A"],
      [P.archived, A, "Archived"],
      [P.b, B, "Program B"],
    ] as const) {
      await admin.query(
        "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [id, o.id, name, U.owner.id],
      );
    }
    for (const [id, o, p, name, status] of [
      [C.open, A, P.a, "Open", "planned"],
      [C.second, A, P.a, "Second", "active"],
      [C.done, A, P.a, "Done", "active"],
      [C.underArchived, A, P.archived, "Under archived", "planned"],
      [C.b, B, P.b, "B cohort", "active"],
    ] as const) {
      await admin.query(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,$4,'2027-01-01','2027-06-30',$5)`,
        [id, o.id, p, name, status],
      );
    }
    await admin.query("UPDATE programs SET status = 'archived' WHERE id = $1", [P.archived]);
    const b = await enrol(B_COORD, C.b, B_LEARNER.id, B.slug);
    expect(b.status).toBe(201);
    bEnrollment = b.body.data.id;

    // Organization S: set up while active (an enrollment through the API), then suspended.
    await admin.query(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'API Org S',$3)",
      [S.id, S.slug, U.owner.id],
    );
    for (const [u, role] of [
      [U.owner, "owner"],
      [S_COORD, "coordinator"],
      [S_LEARNER, "learner"],
    ] as const) {
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)",
        [S.id, u.id, role],
      );
    }
    await admin.query(
      "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,'S Program',$3)",
      [S_PROGRAM, S.id, U.owner.id],
    );
    await admin.query(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'S cohort','2027-01-01','2027-06-30','active')`,
      [S_COHORT, S.id, S_PROGRAM],
    );
    const sEnrol = await enrol(S_COORD, S_COHORT, S_LEARNER.id, S.slug);
    expect(sEnrol.status).toBe(201);
    sEnrollment = sEnrol.body.data.id;
    await admin.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [S.id]);
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, S.id]]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [ALL.map((u) => u.id)]);
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------ permissions

  it.each(STAFF)("%s: view / enrol / withdraw / complete", async (role) => {
    const manage = role !== "assessor";
    const learner = LEARNERS[STAFF.indexOf(role)];
    const res = await enrol(U[role], C.second, learner.id);
    expect(res.status).toBe(manage ? 201 : 403);
    // Make sure an enrollment exists for the view / action checks.
    const id = manage
      ? res.body.data.id
      : (await enrol(U.owner, C.second, learner.id)).body.data.id;
    expect((await list(U[role], C.second)).status).toBe(200);
    expect((await getOne(U[role], id)).status).toBe(200);
    expect((await complete(U[role], id)).status).toBe(manage ? 200 : 403);
    const other = (await enrol(U.owner, C.open, learner.id)).body.data.id;
    expect((await withdraw(U[role], other)).status).toBe(manage ? 200 : 403);
  });

  it("learners cannot enrol, withdraw, complete or view others' enrollments", async () => {
    const l = LEARNERS[4];
    const id = (await enrol(U.owner, C.second, LEARNERS[5].id)).body.data.id;
    expect((await enrol(l, C.second, l.id)).status).toBe(403); // not even themselves
    expect((await list(l, C.second)).status).toBe(403);
    expect((await getOne(l, id)).status).toBe(403);
    expect((await withdraw(l, id)).status).toBe(403);
    expect((await complete(l, id)).status).toBe(403);
  });

  it.each<[string, User | typeof USERS.pat | null, string, number]>([
    ["not signed in", null, A.slug, 401],
    ["outsider", OUTSIDER, A.slug, 404],
    ["member of another organization", B_COORD, A.slug, 404],
    ["Platform Admin (not a member)", USERS.pat, A.slug, 404],
  ])("%s -> %i", async (_label, who, slug, status) => {
    expect((await enrol(who, C.open, LEARNERS[6].id, slug)).status).toBe(status);
    expect(
      (
        await call("cohortEnrollments", "GET", {
          as: who as User,
          params: { cohortId: C.open },
          slug,
        })
      ).status,
    ).toBe(status);
  });

  // ------------------------------------------------------------------ enrolling

  describe("enrolling", () => {
    it("201 with the public fields, learner details and an audit event", async () => {
      const l = LEARNERS[6];
      const res = await enrol(U.coordinator, C.open, l.id);
      expect(res.status).toBe(201);
      const e = res.body.data;
      expect(Object.keys(e).sort()).toEqual(
        [
          "cohortId",
          "completedAt",
          "enrolledAt",
          "id",
          "learner",
          "status",
          "updatedAt",
          "userId",
          "withdrawalNote",
          "withdrawalReason",
          "withdrawnAt",
        ].sort(),
      );
      expect(e).toMatchObject({
        cohortId: C.open,
        userId: l.id,
        status: "active",
        learner: { id: l.id, name: l.name, email: l.email },
        completedAt: null,
        withdrawnAt: null,
        withdrawalReason: null,
      });
      expect(await audit(e.id)).toEqual([
        {
          action: "enrollment.created",
          actor_user_id: U.coordinator.id,
          details: { cohortId: C.open, userId: l.id },
        },
      ]);
      // Duplicate -> 409 on the field.
      const dup = await enrol(U.admin, C.open, l.id);
      expect(dup.status).toBe(409);
      expect(dup.body.error.fieldErrors).toEqual({
        userId: "This learner is already enrolled in this cohort.",
      });
    });

    it.each<[string, () => string, string, number, string | null]>([
      ["staff member", () => U.assessor.id, C.open, 422, "Only learners can be enrolled."],
      ["non-member", () => OUTSIDER.id, C.open, 404, "Member not found."],
      ["other organization's learner", () => B_LEARNER.id, C.open, 404, "Member not found."],
      ["unknown user", () => randomUUID(), C.open, 404, "Member not found."],
      [
        "completed cohort",
        () => LEARNERS[7].id,
        C.done,
        422,
        "This cohort is not open for new enrollments.",
      ],
      [
        "archived program",
        () => LEARNERS[7].id,
        C.underArchived,
        422,
        "Archived programs cannot receive new enrollments.",
      ],
      ["other organization's cohort", () => LEARNERS[7].id, C.b, 404, "Cohort not found."],
      ["unknown cohort", () => LEARNERS[7].id, randomUUID(), 404, "Cohort not found."],
    ])("%s -> %i", async (_label, userId, cohortId, status, message) => {
      if (cohortId === C.done) {
        await admin.query(
          "UPDATE cohorts SET status = 'completed' WHERE id = $1 AND status = 'active'",
          [C.done],
        );
      }
      const res = await enrol(U.owner, cohortId, userId());
      expect(res.status).toBe(status);
      if (message) expect(res.body.error.message).toBe(message);
    });

    it.each([
      ["not a UUID", { userId: "abc" }],
      ["missing userId", {}],
      ["unknown field", { userId: randomUUID(), status: "completed" }],
    ])("invalid body (%s) -> 400", async (_label, body) => {
      const res = await call("cohortEnrollments", "POST", {
        as: U.owner,
        params: { cohortId: C.open },
        body,
      });
      expect(res.status).toBe(400);
    });
  });

  // ------------------------------------------------------- withdraw and complete

  describe("withdraw and complete", () => {
    it("withdraw with a note: reason staff, note kept, audited without the note; then frozen", async () => {
      const l = LEARNERS[8];
      const id = (await enrol(U.owner, C.open, l.id)).body.data.id;
      const res = await withdraw(U.coordinator, id, { note: "  Moved interstate  " });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        status: "withdrawn",
        withdrawalReason: "staff",
        withdrawalNote: "Moved interstate",
      });
      expect(res.body.data.withdrawnAt).not.toBeNull();
      const events = await audit(id);
      expect(events.map((e) => e.action)).toEqual(["enrollment.created", "enrollment.withdrawn"]);
      expect(events[1].details).toEqual({ cohortId: C.open, userId: l.id, reason: "staff" });
      expect(JSON.stringify(events)).not.toContain("Moved interstate");
      for (const again of [await withdraw(U.owner, id), await complete(U.owner, id)]) {
        expect(again.status).toBe(422);
        expect(again.body.error.message).toBe(
          "Completed or withdrawn enrollments cannot be changed.",
        );
      }
      // Re-enrolling after a withdrawal: a new row; history keeps both.
      const again = await enrol(U.owner, C.open, l.id);
      expect(again.status).toBe(201);
      const all = (await list(U.assessor, C.open)).body.data.filter((e: Json) => e.userId === l.id);
      expect(all.map((e: Json) => e.status).sort()).toEqual(["active", "withdrawn"]);
    });

    it("complete: audited; completed blocks a second enrollment in the same cohort", async () => {
      const l = LEARNERS[9];
      const id = (await enrol(U.owner, C.open, l.id)).body.data.id;
      const res = await complete(U.admin, id);
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("completed");
      expect((await audit(id)).map((e) => e.action)).toEqual([
        "enrollment.created",
        "enrollment.completed",
      ]);
      expect((await enrol(U.owner, C.open, l.id)).status).toBe(409);
    });

    it("withdraw validates the note; empty body is fine", async () => {
      const id = (await enrol(U.owner, C.second, LEARNERS[7].id)).body.data.id;
      expect((await withdraw(U.owner, id, { note: "n".repeat(501) })).status).toBe(400);
      expect((await withdraw(U.owner, id, { reason: "membership_removed" })).status).toBe(400);
      expect((await withdraw(U.owner, id, {})).status).toBe(200);
    });

    it("another organization's enrollment id behaves exactly like an unknown id (404), nothing changes", async () => {
      const foreign = await getOne(U.owner, bEnrollment);
      const unknown = await getOne(U.owner, randomUUID());
      expect(foreign.status).toBe(404);
      expect({ ...foreign.body.error, requestId: 0 }).toEqual({
        ...unknown.body.error,
        requestId: 0,
      });
      expect((await withdraw(U.owner, bEnrollment)).status).toBe(404);
      expect((await complete(U.owner, bEnrollment)).status).toBe(404);
      const { rows } = await admin.query("SELECT status FROM enrollments WHERE id = $1", [
        bEnrollment,
      ]);
      expect(rows[0].status).toBe("active");
      expect((await getOne(U.owner, "not-a-uuid")).status).toBe(400);
    });

    it("cross-site POST is refused", async () => {
      const handler = routes.withdraw.POST;
      const req = new NextRequest("http://localhost:3000/api/v1/x", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: "{}",
      });
      const res = await handler(req, {
        params: Promise.resolve({ slug: A.slug, enrollmentId: bEnrollment }),
      });
      expect(res.status).toBe(403);
    });
  });

  // ---------------------------------------------------------- suspended organization

  describe("a suspended organization cannot use the enrollment endpoints", () => {
    const inS = { slug: S.slug };
    it.each<[string, () => Promise<{ status: number; body: Json }>]>([
      [
        "list a cohort's enrollments",
        () =>
          call("cohortEnrollments", "GET", { as: S_COORD, ...inS, params: { cohortId: S_COHORT } }),
      ],
      [
        "enrol",
        () =>
          call("cohortEnrollments", "POST", {
            as: S_COORD,
            ...inS,
            params: { cohortId: S_COHORT },
            body: { userId: S_LEARNER.id },
          }),
      ],
      [
        "get one",
        () =>
          call("enrollment", "GET", { as: S_COORD, ...inS, params: { enrollmentId: sEnrollment } }),
      ],
      [
        "withdraw",
        () =>
          call("withdraw", "POST", {
            as: S_COORD,
            ...inS,
            params: { enrollmentId: sEnrollment },
            body: {},
          }),
      ],
      [
        "complete",
        () =>
          call("complete", "POST", { as: S_COORD, ...inS, params: { enrollmentId: sEnrollment } }),
      ],
      ["learner's own list", () => call("mine", "GET", { as: S_LEARNER, ...inS })],
    ])("%s -> 403", async (_label, request) => {
      const res = await request();
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: "FORBIDDEN",
        message: "This organization is suspended.",
      });
    });

    it("nothing changed in the suspended organization", async () => {
      const { rows } = await admin.query(
        "SELECT status FROM enrollments WHERE organization_id = $1",
        [S.id],
      );
      expect(rows).toEqual([{ status: "active" }]);
    });
  });

  // ------------------------------------------------------------- concurrent changes

  describe("two staff changing the same enrollment at the same moment", () => {
    it.each([
      ["withdraw + complete", "withdraw", "complete"],
      ["complete + withdraw", "complete", "withdraw"],
      ["withdraw + withdraw", "withdraw", "withdraw"],
      ["complete + complete", "complete", "complete"],
    ] as const)(
      "%s: exactly one succeeds, the other gets 422, one audit event",
      async (_l, a, b) => {
        for (let round = 0; round < 3; round++) {
          const learner = mkUser(`race-${a}-${b}-${round}`);
          ALL.push(learner);
          await admin.query(
            "INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)",
            [learner.id, learner.sub, learner.email, learner.name],
          );
          await admin.query(
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
            [A.id, learner.id],
          );
          const id = (await enrol(U.owner, C.open, learner.id)).body.data.id;
          const act = (op: "withdraw" | "complete", who: User) =>
            op === "withdraw" ? withdraw(who, id, { note: `by ${who.name}` }) : complete(who, id);
          // Both requests at once, from two different staff members.
          const results = await Promise.all([act(a, U.coordinator), act(b, U.admin)]);
          expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
          const winner = results.find((r) => r.status === 200)!;
          const loser = results.find((r) => r.status === 422)!;
          expect(loser.body.error.message).toBe(
            "Completed or withdrawn enrollments cannot be changed.",
          );
          // Final state = the winner's change, consistent in the database.
          const { rows } = await admin.query(
            `SELECT status, withdrawal_reason,
                  completed_at IS NOT NULL AS has_completed, withdrawn_at IS NOT NULL AS has_withdrawn
             FROM enrollments WHERE id = $1`,
            [id],
          );
          expect(rows[0].status).toBe(winner.body.data.status);
          expect(rows[0]).toMatchObject(
            winner.body.data.status === "completed"
              ? { withdrawal_reason: null, has_completed: true, has_withdrawn: false }
              : { withdrawal_reason: "staff", has_completed: false, has_withdrawn: true },
          );
          // Exactly one finishing audit event (the winner's).
          const finishing = (await audit(id)).filter((e) => e.action !== "enrollment.created");
          expect(finishing).toHaveLength(1);
        }
      },
    );
  });

  // -------------------------------------------------------- history and learners

  describe("history and the learner's own view", () => {
    it("removed learners appear as learner: null with their userId; /my shows history without access", async () => {
      const l = LEARNERS[10];
      const activeId = (await enrol(U.owner, C.second, l.id)).body.data.id;
      const doneId = (await enrol(U.owner, C.open, l.id)).body.data.id;
      await complete(U.owner, doneId);

      // Learner's own view while a member: both, with cohort/program details.
      const before = await mine(l);
      expect(before.status).toBe(200);
      const byId = (rows: Json[]) => Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId(before.body.data)[activeId]).toMatchObject({
        status: "active",
        cohort: { id: C.second, name: "Second" },
        program: { id: P.a, name: "Program A" },
      });
      expect(Object.keys(byId(before.body.data)[activeId]).sort()).toEqual(
        [
          "cohort",
          "cohortId",
          "completedAt",
          "enrolledAt",
          "id",
          "program",
          "status",
          "withdrawalReason",
          "withdrawnAt",
        ].sort(),
      );

      // Removed from the organization (member list removal path = membership delete).
      await admin.query("BEGIN");
      await admin.query("SELECT set_config('app.user_id', $1, true)", [U.owner.id]);
      await admin.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        A.id,
        l.id,
      ]);
      await admin.query("COMMIT");

      const staffView = await getOne(U.coordinator, activeId);
      expect(staffView.body.data).toMatchObject({
        status: "withdrawn",
        withdrawalReason: "membership_removed",
        userId: l.id,
        learner: null,
      });
      expect((await getOne(U.coordinator, doneId)).body.data).toMatchObject({
        status: "completed",
        learner: null,
      });
      expect((await mine(l)).status).toBe(404); // no longer a member at all

      // Invited back: history visible, no cohort/program details from the earlier membership.
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'learner')",
        [A.id, l.id],
      );
      const after = byId((await mine(l)).body.data);
      expect(after[activeId]).toMatchObject({ status: "withdrawn", cohort: null, program: null });
      expect(after[doneId]).toMatchObject({ status: "completed", cohort: null, program: null });
    });

    it("/my is for learners only, and only their own rows", async () => {
      expect((await mine(U.coordinator)).status).toBe(403);
      const l = LEARNERS[11];
      await enrol(U.owner, C.second, l.id);
      const rows = (await mine(l)).body.data as Json[];
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(JSON.stringify(r)).not.toContain(LEARNERS[10].id);
    });

    it("list filter by status; bad status -> 400", async () => {
      const res = await list(U.owner, C.open, "?status=withdrawn");
      expect(res.status).toBe(200);
      for (const e of res.body.data) expect(e.status).toBe("withdrawn");
      expect((await list(U.owner, C.open, "?status=deleted")).status).toBe(400);
    });

    it("cancelling a cohort through the API withdraws its active enrollments", async () => {
      const cohortRoute =
        (await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/route")) as unknown as Record<
          string,
          Handler
        >;
      const before = (await list(U.owner, C.second, "?status=active")).body.data as Json[];
      expect(before.length).toBeGreaterThan(0);
      const headers = new Headers({ "content-type": "application/json" });
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({
          user: {
            sub: U.coordinator.sub,
            email: U.coordinator.email,
            name: U.coordinator.name,
            dbUserId: U.coordinator.id,
          },
        }),
      );
      headers.set("cookie", `ct_session=${cookies.ct_session}`);
      const res = await cohortRoute.PATCH(
        new NextRequest("http://localhost:3000/api/v1/x", {
          method: "PATCH",
          headers,
          body: '{"status":"cancelled"}',
        }),
        { params: Promise.resolve({ slug: A.slug, cohortId: C.second }) },
      );
      expect(res.status).toBe(200);
      const after = (await list(U.owner, C.second)).body.data as Json[];
      for (const e of before) {
        expect(after.find((a) => a.id === e.id)).toMatchObject({
          status: "withdrawn",
          withdrawalReason: "cohort_cancelled",
        });
      }
    });
  });
});
