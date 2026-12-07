import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 12.4: the report API end to end - real route handlers, the apiRoute wrapper (signed
 * Cognito session cookie, Stage 5 organization check), the Stage 12.3 loaders and the 0035
 * functions on the real test database as the restricted application role.
 *
 * Organization R: programs P1 (600-minute requirement) and P2; cohorts K1 (P1) and K2 (P2).
 *   e1 Ava/K1/active: approved 600, pending 60, revoked 90 -> eligible; certificate c1 (valid,
 *      expires in 20 days); e2 Ben/K1/completed: approved 100; certificate c2 revoked;
 *   e3 Ava/K2/active (no requirements); 30 bulk learners in K2 (paging).
 * Organization B: its own coordinator and learner (the other tenant).
 */
describe.skipIf(!hasTestDatabase)("report API (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let routes: Record<string, Handler>;
  let reports: typeof import("@/server/training/reports");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
  }
  const R: Org = { id: randomUUID(), slug: `t124-${run}-r` };
  const B: Org = { id: randomUUID(), slug: `t124-${run}-b` };
  interface Person {
    id: string;
    sub: string;
    email: string;
    name: string;
    org: Org;
    role: Role | null;
  }
  const people: Record<string, Person> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const [P1, P2, PB] = [randomUUID(), randomUUID(), randomUUID()];
  const [K1, K2, KB] = [randomUUID(), randomUUID(), randomUUID()];
  const [e1, e2, e3, eB] = [1, 2, 3, 4].map(() => randomUUID());
  const H: Record<string, string> = {};
  const C: Record<string, { id: string; code: string }> = {};
  const STAFF = ["owner", "admin", "coord"] as const;
  const STAFF_ROUTES = ["completion", "cohorts", "learners", "hours", "certificates"] as const;

  async function replica(fn: () => Promise<unknown>) {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      await fn();
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  async function addPerson(who: string, role: Role | null, org: Org, name = `T124 ${who}`) {
    const p: Person = {
      id: randomUUID(),
      sub: `t124-${run}-${who}`,
      email: `t124-${run}-${who}@example.com`,
      name,
      org,
      role,
    };
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      p.id,
      p.sub,
      p.email,
      p.name,
    ]);
    if (role) {
      await replica(() =>
        q(
          "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '3 years')",
          [org.id, p.id, role],
        ),
      );
    }
    people[who] = p;
  }

  const actor = (who: string) => ({
    user: { id: people[who].id },
    org: { id: people[who].org.id },
    role: people[who].role as Role,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Json = Record<string, any>;
  async function call(
    route: string,
    o: { as: string | null; slug?: string; query?: string; headers?: Record<string, string> },
  ) {
    const headers = new Headers(o.headers);
    if (o.as) {
      const p = people[o.as];
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({ user: { sub: p.sub, email: p.email, name: p.name, dbUserId: p.id } }),
      );
      headers.set("cookie", `ct_session=${cookies.ct_session}`);
    }
    const req = new NextRequest(`http://localhost:3000/api/v1/x${o.query ?? ""}`, { headers });
    const res = await routes[route](req, {
      params: Promise.resolve({ slug: o.slug ?? R.slug }),
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as Json };
  }
  /** What the API should return: the loader's result as JSON (dates become strings). */
  const asJson = (v: unknown) => JSON.parse(JSON.stringify(v));

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    routes = {
      completion: (await import("@/app/api/v1/orgs/[slug]/reports/completion/route")).GET,
      cohorts: (await import("@/app/api/v1/orgs/[slug]/reports/cohorts/route")).GET,
      learners: (await import("@/app/api/v1/orgs/[slug]/reports/learners/route")).GET,
      hours: (await import("@/app/api/v1/orgs/[slug]/reports/hours/route")).GET,
      certificates: (await import("@/app/api/v1/orgs/[slug]/reports/certificates/route")).GET,
      myReport: (await import("@/app/api/v1/orgs/[slug]/my/report/route")).GET,
    } as Record<string, Handler>;
    reports = await import("@/server/training/reports");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    for (const [org, who] of [
      [R, "owner"],
      [B, "ownerB"],
    ] as const) {
      await addPerson(who, null, org);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T124 ${org.slug}`, people[who].id],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, people[who].id],
      );
      people[who].role = "owner";
    }
    await addPerson("admin", "admin", R);
    await addPerson("coord", "coordinator", R);
    await addPerson("assessor", "assessor", R);
    await addPerson("l1", "learner", R, "Ava Learner");
    await addPerson("l2", "learner", R, "Ben Learner");
    await addPerson("lNone", "learner", R, "No Enrollments");
    await addPerson("coordB", "coordinator", B);
    await addPerson("lB", "learner", B, "Zed Other");
    await addPerson("nobody", null, R); // signed in, member of nothing

    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$4,'Alpha Program','active'), ($2,$4,'Beta Program','active'),
         ($3,$5,'B Program','active')`,
      [P1, P2, PB, R.id, B.id],
    );
    await replica(async () => {
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
           ($1,$4,$5,'K1 Spring','2026-01-31','2026-12-31','active'),
           ($2,$4,$6,'K2 Beta','2025-03-01','2025-12-31','completed'),
           ($3,$7,$8,'KB','2026-01-01','2026-12-31','active')`,
        [K1, K2, KB, R.id, P1, P2, B.id, PB],
      );
      const en = (id: string, org: Org, cohort: string, who: string, status: string, at: string) =>
        q(
          `INSERT INTO enrollments (id, organization_id, cohort_id, user_id, status, created_at,
                                    completed_at)
           VALUES ($1,$2,$3,$4,$5::enrollment_status,$6::timestamptz,
                   CASE WHEN $5 = 'completed' THEN '2026-10-01T08:00:00Z'::timestamptz END)`,
          [id, org.id, cohort, people[who].id, status, at],
        );
      await en(e1, R, K1, "l1", "active", "2026-02-01T00:30:00Z");
      await en(e2, R, K1, "l2", "completed", "2026-02-02T10:00:00Z");
      await en(e3, R, K2, "l1", "active", "2025-03-02T10:00:00Z");
      await en(eB, B, KB, "lB", "active", "2026-02-01T10:00:00Z");
      await q(
        `INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes, status)
         VALUES ($1,$2,'min_hours',600,'active')`,
        [R.id, P1],
      );
      const hour = async (
        key: string,
        enrollment: string,
        who: string,
        minutes: number,
        status: string,
        activity: string,
        created: string,
        reviewed: string | null,
        revoked: string | null = null,
      ) => {
        const id = randomUUID();
        await q(
          `INSERT INTO hour_entries (id, organization_id, enrollment_id, learner_user_id,
                                     activity_date, minutes, description, status, category,
                                     reviewed_at, reviewed_by_user_id, review_note, revoked_at,
                                     revoked_by_user_id, revocation_reason, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,'Private activity description',$7::hour_entry_status,
                   'classroom',$8::timestamptz, CASE WHEN $8::timestamptz IS NOT NULL THEN $9::uuid END,
                   CASE WHEN $8::timestamptz IS NOT NULL THEN 'Private review note' END,
                   $10::timestamptz,
                   CASE WHEN $10::timestamptz IS NOT NULL THEN $9::uuid END,
                   CASE WHEN $10::timestamptz IS NOT NULL THEN 'Private revocation reason' END,
                   $11::timestamptz)`,
          [
            id,
            people[who].org.id,
            enrollment,
            people[who].id,
            activity,
            minutes,
            status,
            reviewed,
            people.coord.id,
            revoked,
            created,
          ],
        );
        H[key] = id;
      };
      await hour(
        "a",
        e1,
        "l1",
        600,
        "approved",
        "2026-03-01",
        "2026-03-02T09:00:00Z",
        "2026-03-05T12:00:00Z",
      );
      await hour("p", e1, "l1", 60, "submitted", "2026-06-01", "2026-06-01T00:00:00Z", null);
      await hour(
        "r",
        e1,
        "l1",
        90,
        "revoked",
        "2026-03-22",
        "2026-04-05T09:00:00Z",
        "2026-04-06T09:00:00Z",
        "2026-04-07T09:00:00Z",
      );
      await hour(
        "b",
        e2,
        "l2",
        100,
        "approved",
        "2026-03-02",
        "2026-03-03T09:00:00Z",
        "2026-03-04T09:00:00Z",
      );
      const cert = async (
        key: string,
        enrollment: string,
        who: string,
        program: string,
        issued: string,
        expires: string | null,
        revoked = false,
      ) => {
        const id = randomUUID();
        await q(
          `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                     certificate_number, verification_code, title, issued_at,
                                     expires_at, status, requirements_snapshot, revoked_at,
                                     revocation_reason)
           VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
                   'Certificate of Clinical Competence', $6::timestamptz,
                   CASE WHEN $7::text IS NULL THEN NULL ELSE now() + $7::interval END,
                   $8::text::certificate_status, '{"version":1,"requirements":[]}'::jsonb,
                   CASE WHEN $8::text = 'revoked' THEN now() END,
                   CASE WHEN $8::text = 'revoked' THEN 'Private certificate revocation reason' END)`,
          [
            id,
            R.id,
            enrollment,
            people[who].id,
            program,
            issued,
            expires,
            revoked ? "revoked" : "valid",
          ],
        );
        const code = (await q("SELECT verification_code FROM certificates WHERE id = $1", [id]))
          .rows[0].verification_code as string;
        C[key] = { id, code };
      };
      await cert("c1", e1, "l1", P1, "2026-11-01T00:30:00Z", "20 days");
      await cert("c2", e2, "l2", P1, "2026-10-02T10:00:00Z", null, true);
      await q(
        `WITH u AS (
           INSERT INTO users (id, cognito_sub, email, name)
           SELECT gen_random_uuid(), 't124-${run}-bulk-' || g, 't124-${run}-bulk-' || g || '@example.com',
                  'Bulk Learner ' || lpad(g::text, 2, '0')
             FROM generate_series(1, 30) g
           RETURNING id),
         m AS (
           INSERT INTO memberships (organization_id, user_id, role, created_at)
           SELECT $1, u.id, 'learner', now() - interval '3 years' FROM u RETURNING user_id)
         INSERT INTO enrollments (organization_id, cohort_id, user_id, created_at)
         SELECT $1, $2, m.user_id, '2025-03-05T10:00:00Z' FROM m`,
        [R.id, K2],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[R.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t124-${run}-%`]);
    await admin.end();
    await client.closeDb();
  });

  // ================================================================== authorization
  describe("authorization and tenant isolation", () => {
    it("owner, admin and coordinator can use every staff report API", async () => {
      for (const who of STAFF) {
        for (const route of STAFF_ROUTES) {
          const r = await call(route, { as: who });
          expect(r.status, `${who} ${route}`).toBe(200);
          expect(r.body.data, `${who} ${route}`).toBeDefined();
        }
      }
    });

    it("assessors and learners are refused (403) and get no data", async () => {
      for (const who of ["assessor", "l1"]) {
        for (const route of STAFF_ROUTES) {
          const r = await call(route, { as: who });
          expect(r.status, `${who} ${route}`).toBe(403);
          expect(r.body.data).toBeUndefined();
          expect(r.text).not.toMatch(/Ava|Ben|Alpha|Bulk/);
        }
      }
    });

    it("a learner cannot use a staff API to look up another learner", async () => {
      const r = await call("learners", { as: "l1", query: "?learner=Ben" });
      expect(r.status).toBe(403);
      expect(r.text).not.toContain("Ben");
    });

    it("not signed in -> 401 on every report API", async () => {
      for (const route of [...STAFF_ROUTES, "myReport"]) {
        const r = await call(route, { as: null });
        expect(r.status, route).toBe(401);
        expect(r.body.error.code).toBe("UNAUTHENTICATED");
      }
    });

    it("another organization's slug -> 404, exactly like an unknown organization", async () => {
      for (const route of [...STAFF_ROUTES, "myReport"]) {
        const other = await call(route, { as: "coordB", slug: R.slug });
        const unknown = await call(route, { as: "coordB", slug: `t124-${run}-nope` });
        expect(other.status, route).toBe(404);
        expect(unknown.status, route).toBe(404);
        expect(other.body.error.message).toBe(unknown.body.error.message);
        const stranger = await call(route, { as: "nobody" });
        expect(stranger.status, route).toBe(404);
      }
    });

    it("each organization's staff see only their own data (changing the slug cannot bypass it)", async () => {
      const own = await call("learners", { as: "coordB", slug: B.slug, query: "?pageSize=100" });
      expect(own.status).toBe(200);
      expect(own.body.data.map((x: Json) => x.enrollmentId)).toEqual([eB]);
      const fromR = await call("learners", { as: "coord", slug: R.slug, query: "?pageSize=100" });
      expect(fromR.body.data.map((x: Json) => x.enrollmentId)).not.toContain(eB);
      // A member of R asking for B's slug: not a member there -> 404.
      expect((await call("learners", { as: "coord", slug: B.slug })).status).toBe(404);
    });

    it("organization, role and user ids from the client are never trusted", async () => {
      for (const query of [
        `?orgId=${B.id}`,
        `?organizationId=${B.id}`,
        "?role=owner",
        `?userId=${people.coord.id}`,
      ]) {
        const r = await call("learners", { as: "l1", query });
        // Unknown fields are refused before anything else is decided.
        expect(r.status, query).toBe(400);
        expect(r.text).not.toContain("Ava Learner");
      }
      // Headers that look like context are ignored: B's coordinator still sees only B.
      const r = await call("learners", {
        as: "coordB",
        slug: B.slug,
        headers: { "x-org-id": R.id, "x-user-role": "owner", "x-user-id": people.coord.id },
      });
      expect(r.status).toBe(200);
      expect(r.body.data.map((x: Json) => x.enrollmentId)).toEqual([eB]);
      // A learner with a header claiming a staff role is still refused.
      const l = await call("cohorts", { as: "l1", headers: { "x-user-role": "owner" } });
      expect(l.status).toBe(403);
    });

    it("My report: learners only, own enrollments only, no parameter to ask for another", async () => {
      const ava = await call("myReport", { as: "l1" });
      expect(ava.status).toBe(200);
      expect(ava.body.data.map((x: Json) => x.enrollmentId).sort()).toEqual([e1, e3].sort());
      const ben = await call("myReport", { as: "l2" });
      expect(ben.body.data.map((x: Json) => x.enrollmentId)).toEqual([e2]);
      const none = await call("myReport", { as: "lNone" });
      expect(none.body).toEqual({ data: [] });
      for (const who of [...STAFF, "assessor"]) {
        expect((await call("myReport", { as: who })).status, who).toBe(403);
      }
      for (const query of [`?learner=Ben`, `?userId=${people.l2.id}`, `?enrollmentId=${e2}`]) {
        const r = await call("myReport", { as: "l1", query });
        expect(r.status, query).toBe(400);
        expect(r.text).not.toContain(e2);
      }
      // B's learner with R's slug: 404 (not a member there).
      expect((await call("myReport", { as: "lB" })).status).toBe(404);
    });
  });

  // ================================================================== data
  describe("data: the same as the Stage 12.3 loaders", () => {
    it("completion", async () => {
      const r = await call("completion", { as: "coord", query: `?program=${P1}` });
      const expected = asJson(await reports.getCompletionReport(actor("coord"), { program: P1 }));
      delete expected.generatedAt;
      const { generatedAt, ...got } = r.body.data;
      expect(typeof generatedAt).toBe("string");
      expect(got).toEqual(expected);
      expect(got.summary.totalEnrollments).toBe(2);
      expect(r.body.meta).toBeUndefined();
    });

    it("cohorts", async () => {
      const r = await call("cohorts", {
        as: "admin",
        query: "?cohortStatus=completed&sort=name_asc",
      });
      const expected = await reports.getCohortReport(actor("admin"), {
        ...reports.parseCohortQuery({}).query,
        cohortStatus: "completed",
        sort: "name_asc",
      });
      expect(r.body.data).toEqual(asJson(expected.items));
      expect(r.body.data.map((x: Json) => [x.cohortId, x.startDate])).toEqual([[K2, "2025-03-01"]]);
    });

    it("learner progress, with filters and plain-text dates", async () => {
      const r = await call("learners", {
        as: "owner",
        query: `?cohort=${K1}&eligibility=eligible&learner=ava`,
      });
      expect(r.body.data).toHaveLength(1);
      expect(r.body.data[0]).toMatchObject({
        enrollmentId: e1,
        eligibilityStatus: "eligible",
        approvedMinutes: 600,
        pendingMinutes: 60,
        enrolledOn: "2026-02-01", // created 00:30 UTC: the same UTC day, no shift
        certificateStatus: "valid",
      });
      const expected = await reports.getLearnerReport(actor("owner"), {
        ...reports.parseLearnerQuery({}).query,
        cohort: K1,
        eligibility: "eligible",
        learner: "ava",
      });
      expect(r.body.data).toEqual(asJson(expected.items));
    });

    it("pagination metadata uses the database total", async () => {
      const p1 = await call("learners", { as: "coord" });
      expect(p1.body.data).toHaveLength(25);
      expect(p1.body.meta).toEqual({
        page: 1,
        pageSize: 25,
        total: 33,
        totalPages: 2,
        hasNext: true,
        hasPrevious: false,
      });
      const p2 = await call("learners", { as: "coord", query: "?page=2" });
      expect(p2.body.data).toHaveLength(8);
      expect(p2.body.meta).toEqual({
        page: 2,
        pageSize: 25,
        total: 33,
        totalPages: 2,
        hasNext: false,
        hasPrevious: true,
      });
      const ids = new Set([...p1.body.data, ...p2.body.data].map((x: Json) => x.enrollmentId));
      expect(ids.size).toBe(33);
      // Filters stay applied on another page.
      const f2 = await call("learners", { as: "coord", query: `?cohort=${K2}&pageSize=10&page=4` });
      expect(f2.body.meta).toMatchObject({ page: 4, pageSize: 10, total: 31, totalPages: 4 });
      expect(f2.body.data).toHaveLength(1);
      // Empty result.
      const empty = await call("learners", { as: "coord", query: "?learner=zzz-nobody" });
      expect(empty.body).toEqual({
        data: [],
        meta: {
          page: 1,
          pageSize: 25,
          total: 0,
          totalPages: 0,
          hasNext: false,
          hasPrevious: false,
        },
      });
      // 100 is the most per page.
      const big = await call("learners", { as: "coord", query: "?pageSize=100" });
      expect(big.body.data).toHaveLength(33);
      expect((await call("learners", { as: "coord", query: "?pageSize=101" })).status).toBe(400);
    });

    it("training hours: summary (default) and entries; ledger rules kept", async () => {
      const sum = await call("hours", { as: "coord", query: "?learner=Ava" });
      expect(sum.body.meta.view).toBe("summary");
      const row = sum.body.data.find((x: Json) => x.enrollmentId === e1);
      expect(row).toMatchObject({ approvedMinutes: 600, pendingMinutes: 60, revokedMinutes: 90 });
      const expected = await reports.getHoursSummaryReport(actor("coord"), {
        ...reports.parseHoursSummaryQuery({}).query,
        learner: "Ava",
      });
      expect(sum.body.data).toEqual(asJson(expected.items));

      const pending = await call("hours", { as: "coord", query: "?view=entries&status=submitted" });
      expect(pending.body.meta).toMatchObject({ view: "entries", total: 1 });
      expect(pending.body.data.map((x: Json) => [x.hourEntryId, x.status])).toEqual([
        [H.p, "submitted"],
      ]);
      const day = await call("hours", {
        as: "coord",
        query: "?view=entries&approvedFrom=2026-03-05&approvedTo=2026-03-05",
      });
      expect(day.body.data.map((x: Json) => [x.hourEntryId, x.activityDate])).toEqual([
        [H.a, "2026-03-01"],
      ]);
    });

    it("certificates: statuses from the database", async () => {
      const r = await call("certificates", { as: "coord" });
      const by = Object.fromEntries(r.body.data.map((x: Json) => [x.certificateId, x]));
      expect(by[C.c1.id]).toMatchObject({ status: "expiring_30", issuedOn: "2026-11-01" });
      expect(by[C.c2.id]).toMatchObject({ status: "revoked" });
      const expected = await reports.getCertificateReport(
        actor("coord"),
        reports.parseCertificateQuery({}).query,
      );
      expect(r.body.data).toEqual(asJson(expected.items));
      const revoked = await call("certificates", { as: "coord", query: "?status=revoked" });
      expect(revoked.body.data.map((x: Json) => x.certificateId)).toEqual([C.c2.id]);
    });

    it("nothing private in any response", async () => {
      const texts = await Promise.all([
        ...STAFF_ROUTES.map((r) => call(r, { as: "owner", query: "" }).then((x) => x.text)),
        call("hours", { as: "owner", query: "?view=entries&pageSize=100" }).then((x) => x.text),
        call("myReport", { as: "l1" }).then((x) => x.text),
      ]);
      for (const text of texts) {
        for (const secret of ["Private", C.c1.code, C.c2.code, "verification", "storage"]) {
          expect(text).not.toContain(secret);
        }
      }
    });
  });

  // ================================================================== validation
  describe("validation (400, with the field named)", () => {
    it.each([
      ["completion", "?program=not-a-uuid", "program"],
      ["cohorts", "?cohort=12345", "cohort"],
      ["cohorts", "?cohortStatus=archived", "cohortStatus"],
      ["learners", "?enrollmentStatus=paused", "enrollmentStatus"],
      ["learners", "?assessmentStatus=failed", "assessmentStatus"],
      ["learners", "?certificateStatus=expiring_30", "certificateStatus"],
      ["learners", "?sort=surname", "sort"],
      ["learners", "?sort=learner_desc", "sort"],
      ["learners", "?page=0", "page"],
      ["learners", "?page=-1", "page"],
      ["learners", "?pageSize=101", "pageSize"],
      ["hours", "?view=daily", "view"],
      ["hours", "?view=entries&status=pending", "status"],
      ["hours", "?view=entries&submittedFrom=2026-13-01", "submittedFrom"],
      ["hours", "?view=entries&submittedFrom=2026-05-02&submittedTo=2026-05-01", "submittedTo"],
      ["hours", "?view=entries&approvedFrom=2010-01-01&approvedTo=2026-01-01", "approvedTo"],
      ["certificates", "?issuedTo=2026-02-29", "issuedTo"],
      ["certificates", "?expiresFrom=2016-03-15&expiresTo=2026-03-16", "expiresTo"],
      ["certificates", "?sort=holder_desc", "sort"],
    ])("%s%s -> 400 on %s", async (route, query, field) => {
      const r = await call(route, { as: "coord", query });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("VALIDATION_FAILED");
      expect(Object.keys(r.body.error.fieldErrors)).toContain(field);
    });

    it("invalid combinations: a filter the report or view does not have", async () => {
      for (const [route, query] of [
        ["hours", "?status=approved"], // summary view has no status
        ["hours", "?approvedFrom=2026-01-01"], // summary view has no dates
        ["certificates", `?cohort=${K1}`], // certificates have no cohort filter
        ["completion", "?page=2"], // completion is not paged
        ["cohorts", "?learner=Ava"], // cohorts have no learner search
      ]) {
        const r = await call(route, { as: "coord", query });
        expect(r.status, `${route}${query}`).toBe(400);
        expect(r.body.error.fieldErrors).toBeDefined();
      }
    });

    it("exactly 10 years is accepted", async () => {
      const entries = await call("hours", {
        as: "coord",
        query: "?view=entries&approvedFrom=2016-03-05&approvedTo=2026-03-05",
      });
      expect(entries.status).toBe(200);
      expect(entries.body.data.map((x: Json) => x.hourEntryId).sort()).toEqual([H.a, H.b].sort());
      const certs = await call("certificates", {
        as: "coord",
        query: "?issuedFrom=2016-11-01&issuedTo=2026-11-01",
      });
      expect(certs.status).toBe(200);
      expect(certs.body.meta.total).toBe(2);
    });

    it("error bodies never contain SQL, database names or stack traces", async () => {
      const r = await call("learners", { as: "coord", query: "?sort=1;SELECT%20pg_sleep(1)" });
      expect(r.status).toBe(400);
      for (const leak of ["SELECT", "pg_sleep", "app.report", "postgres", "    at "]) {
        expect(r.text).not.toContain(leak);
      }
    });
  });
});
