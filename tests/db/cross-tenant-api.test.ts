import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, acquireExportJobLock, hasTestDatabase } from "./test-db";

/**
 * Step 10 (P1): cross-organization isolation across EVERY /api/v1/orgs/[slug] handler (33),
 * end to end - the real route handlers, the apiRoute wrapper, the services and the real test
 * database as the restricted app role (RLS on), with local file storage in a temporary folder.
 *
 * The attacker is the OWNER of organization A: every permission there, so any refusal below comes
 * from the organization boundary, never from a missing role permission. Organization B has one
 * record of every kind (program, course, module, cohort, enrollment, certificate, material, ready
 * report export) whose ids the attacker knows.
 *
 *  1. Organization B's slug in the URL (with B's real ids)  -> 404, the same body as an unknown
 *     organization (the response never reveals that B exists).
 *  2. Organization A's slug with B's record ids in the path -> 404, exactly the same code and
 *     message as a random, non-existent id (no "exists elsewhere" signal).
 *  3. B's ids hidden inside A's own requests (body fields, report/register filters) -> the same
 *     answer as a random id, never success, never B's data.
 *  4. Controls: B's own members CAN reach the very same ids (so the 404s are not caused by bad
 *     fixtures or invalid requests), and the A owner CAN use its own organization.
 *  5. Nothing changed: every row of every table with an organization_id, for B AND A, is
 *     byte-for-byte the same after all attacks, and no response contains B's secret marker.
 *
 * Existing per-feature tests (reports-api, certificate-api, report-download, training-api,
 * enrollments-api, materials-*) cover roles and many cross-tenant cases in depth; this file is
 * the single exhaustive matrix over all organization API handlers. Fixtures t10x-*.
 */
describe.skipIf(!hasTestDatabase)(
  "cross-organization isolation: every /api/v1/orgs handler",
  () => {
    type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
    type Module = Record<string, Handler>;
    let routes: Record<RouteKey, Module>;
    let helpers: typeof import("../helpers");
    let client: typeof import("@/server/db/client");
    let storageConfig: typeof import("@/server/storage/config");
    let admin: pg.Client;
    let app: pg.Pool;
    let dir: string;
    let releaseLock: () => Promise<void>;

    const run = randomUUID().slice(0, 6);
    const SECRET = `SecretB${run}`; // in every B name: must never appear in an attacker's response
    const mkUser = (label: string) => {
      const sub = `t10x-${run}-${label}`;
      return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T10x ${label}` };
    };
    const P = {
      aOwner: mkUser("a-owner"),
      aLearner: mkUser("a-learner"),
      bOwner: mkUser("b-owner"),
      bCoord: mkUser("b-coord"),
      bLearner: mkUser("b-learner"),
    };
    type Who = keyof typeof P;

    const A = { id: randomUUID(), slug: `t10x-${run}-a` };
    const B = { id: randomUUID(), slug: `t10x-${run}-b` };
    const UNKNOWN_SLUG = `t10x-${run}-nope`;

    // Organization B's records (the targets) and A's own records (for body-id tests).
    const ID = {
      programB: randomUUID(),
      courseB: randomUUID(),
      moduleB: randomUUID(),
      cohortB: randomUUID(),
      enrollmentB: randomUUID(),
      certificateB: randomUUID(),
      materialB: randomUUID(),
      exportB: "", // created through the export functions (ready, requested by B's coordinator)
      programA: randomUUID(),
      courseA: randomUUID(),
      cohortA: randomUUID(),
    };
    const FILE = { name: "guide.pdf", type: "application/pdf", size: 1000 };

    const ROUTE_KEYS = [
      "certificates",
      "certificate",
      "certDownload",
      "certRevoke",
      "cohortEnrollments",
      "cohort",
      "enrollComplete",
      "enrollment",
      "enrollWithdraw",
      "materials",
      "material",
      "matArchive",
      "matFinalize",
      "matReplace",
      "matUpload",
      "members",
      "myCertificates",
      "myEnrollments",
      "myReport",
      "programCohorts",
      "program",
      "programs",
      "exportDownload",
      "repCertificates",
      "repCohorts",
      "repCompletion",
      "repLearners",
    ] as const;
    type RouteKey = (typeof ROUTE_KEYS)[number];

    /** One handler call aimed at organization B's records. */
    interface Case {
      route: RouteKey;
      method: "GET" | "POST" | "PATCH";
      /** Path ids (besides the slug). */
      params?: () => Record<string, string>;
      body?: () => Record<string, unknown>;
      /** Who in B may legitimately make this GET (the control); omitted for changes. */
      control?: Who;
    }

    /** All 33 /api/v1/orgs handlers, each with B's real ids and a body that passes validation. */
    const CASES: Case[] = [
      { route: "certificates", method: "GET", control: "bOwner" },
      {
        route: "certificate",
        method: "GET",
        params: () => ({ certificateId: ID.certificateB }),
        control: "bOwner",
      },
      {
        route: "certDownload",
        method: "GET",
        params: () => ({ certificateId: ID.certificateB }),
        control: "bLearner",
      },
      {
        route: "certRevoke",
        method: "POST",
        params: () => ({ certificateId: ID.certificateB }),
        body: () => ({ reason: "Cross-tenant revoke attempt" }),
      },
      {
        route: "cohortEnrollments",
        method: "GET",
        params: () => ({ cohortId: ID.cohortB }),
        control: "bOwner",
      },
      {
        route: "cohortEnrollments",
        method: "POST",
        params: () => ({ cohortId: ID.cohortB }),
        body: () => ({ userId: P.aLearner.id }),
      },
      {
        route: "cohort",
        method: "GET",
        params: () => ({ cohortId: ID.cohortB }),
        control: "bOwner",
      },
      {
        route: "cohort",
        method: "PATCH",
        params: () => ({ cohortId: ID.cohortB }),
        body: () => ({ name: "Hijacked cohort" }),
      },
      { route: "enrollComplete", method: "POST", params: () => ({ enrollmentId: ID.enrollmentB }) },
      {
        route: "enrollment",
        method: "GET",
        params: () => ({ enrollmentId: ID.enrollmentB }),
        control: "bOwner",
      },
      {
        route: "enrollWithdraw",
        method: "POST",
        params: () => ({ enrollmentId: ID.enrollmentB }),
        body: () => ({}),
      },
      {
        route: "materials",
        method: "POST",
        body: () => ({ courseId: ID.courseB, title: "Hijacked material", file: FILE }),
      },
      {
        route: "material",
        method: "GET",
        params: () => ({ materialId: ID.materialB }),
        control: "bOwner",
      },
      {
        route: "material",
        method: "PATCH",
        params: () => ({ materialId: ID.materialB }),
        body: () => ({ title: "Hijacked title" }),
      },
      { route: "matArchive", method: "POST", params: () => ({ materialId: ID.materialB }) },
      {
        route: "matFinalize",
        method: "POST",
        params: () => ({ materialId: ID.materialB }),
        body: () => ({}),
      },
      {
        route: "matReplace",
        method: "POST",
        params: () => ({ materialId: ID.materialB }),
        body: () => ({ file: FILE }),
      },
      { route: "matUpload", method: "POST", params: () => ({ materialId: ID.materialB }) },
      { route: "members", method: "GET", control: "bOwner" },
      { route: "myCertificates", method: "GET", control: "bLearner" },
      { route: "myEnrollments", method: "GET", control: "bLearner" },
      { route: "myReport", method: "GET", control: "bLearner" },
      {
        route: "programCohorts",
        method: "GET",
        params: () => ({ programId: ID.programB }),
        control: "bOwner",
      },
      {
        route: "programCohorts",
        method: "POST",
        params: () => ({ programId: ID.programB }),
        body: () => ({ name: "Hijacked cohort", startDate: "2027-01-01", endDate: "2027-02-01" }),
      },
      {
        route: "program",
        method: "GET",
        params: () => ({ programId: ID.programB }),
        control: "bOwner",
      },
      {
        route: "program",
        method: "PATCH",
        params: () => ({ programId: ID.programB }),
        body: () => ({ description: "Hijacked" }),
      },
      { route: "programs", method: "GET", control: "bOwner" },
      { route: "programs", method: "POST", body: () => ({ name: "Hijacked program" }) },
      {
        route: "exportDownload",
        method: "GET",
        params: () => ({ exportId: ID.exportB }),
        control: "bCoord",
      },
      { route: "repCertificates", method: "GET", control: "bOwner" },
      { route: "repCohorts", method: "GET", control: "bOwner" },
      { route: "repCompletion", method: "GET", control: "bOwner" },
      { route: "repLearners", method: "GET", control: "bOwner" },
    ];
    const label = (c: Case) => `${c.method} ${c.route}`;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type Json = Record<string, any>;
    interface Call {
      as: Who;
      slug: string;
      params?: Record<string, string>;
      body?: unknown;
      query?: string;
    }

    async function call(route: RouteKey, method: string, o: Call) {
      const handler = routes[route][method];
      if (!handler) throw new Error(`${method} ${route} not exported`);
      const who = P[o.as];
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({
          user: { sub: who.sub, email: who.email, name: who.name, dbUserId: who.id },
        }),
      );
      const headers = new Headers({ cookie: `ct_session=${cookies.ct_session}` });
      if (o.body !== undefined) headers.set("content-type", "application/json");
      const req = new NextRequest(`http://localhost:3000/api/v1/x${o.query ?? ""}`, {
        method,
        headers,
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
      });
      const res = await handler(req, { params: Promise.resolve({ slug: o.slug, ...o.params }) });
      const text = await res.text();
      let body: Json = {};
      try {
        body = JSON.parse(text) as Json;
      } catch {
        body = { raw: text };
      }
      return { status: res.status, body, text };
    }
    const run_ = (c: Case, o: Partial<Call> & { as: Who; slug: string }) =>
      call(c.route, c.method, { params: c.params?.(), body: c.body?.(), ...o });

    /** The comparable part of an error (the request id differs per request). */
    const errorOf = (r: { status: number; body: Json }) => ({
      status: r.status,
      code: r.body.error?.code,
      message: r.body.error?.message,
    });
    const randomized = (v: Record<string, string> | undefined) =>
      v && Object.fromEntries(Object.keys(v).map((k) => [k, randomUUID()]));
    const expectNoLeak = (r: { text: string }, what: string) => {
      expect(r.text, what).not.toContain(SECRET);
      for (const id of [
        ID.programB,
        ID.courseB,
        ID.moduleB,
        ID.cohortB,
        ID.enrollmentB,
        ID.certificateB,
        ID.materialB,
        ID.exportB,
        B.id,
      ]) {
        expect(r.text, `${what} leaks ${id}`).not.toContain(id);
      }
    };

    /** Every row of every table that has an organization_id, for one organization. */
    async function snapshot(orgId: string) {
      const { rows: tables } = await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'organization_id' ORDER BY table_name`,
      );
      const out: Record<string, string> = {};
      for (const { table_name } of tables) {
        const { rows } = await admin.query(
          `SELECT to_jsonb(t) AS row FROM public.${pg.escapeIdentifier(table_name)} t
          WHERE organization_id = $1 ORDER BY to_jsonb(t)::text`,
          [orgId],
        );
        out[table_name] = JSON.stringify(rows.map((r) => r.row));
      }
      const org = await admin.query(
        "SELECT to_jsonb(o) AS row FROM organizations o WHERE id = $1",
        [orgId],
      );
      out.organizations = JSON.stringify(org.rows);
      return out;
    }

    // Its own step: this only waits its turn behind the other export-job test files. The real
    // setup below keeps the default time limit.
    beforeAll(async () => {
      releaseLock = await acquireExportJobLock();
    }, 120_000);

    beforeAll(async () => {
      process.env.DATABASE_URL = TEST_DB.app;
      routes = {
        certificates: await import("@/app/api/v1/orgs/[slug]/certificates/route"),
        certificate: await import("@/app/api/v1/orgs/[slug]/certificates/[certificateId]/route"),
        certDownload:
          await import("@/app/api/v1/orgs/[slug]/certificates/[certificateId]/download/route"),
        certRevoke:
          await import("@/app/api/v1/orgs/[slug]/certificates/[certificateId]/revoke/route"),
        cohortEnrollments:
          await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/enrollments/route"),
        cohort: await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/route"),
        enrollComplete:
          await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/complete/route"),
        enrollment: await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/route"),
        enrollWithdraw:
          await import("@/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/withdraw/route"),
        materials: await import("@/app/api/v1/orgs/[slug]/materials/route"),
        material: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/route"),
        matArchive: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/archive/route"),
        matFinalize: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/finalize/route"),
        matReplace: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/replace/route"),
        matUpload: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/upload/route"),
        members: await import("@/app/api/v1/orgs/[slug]/members/route"),
        myCertificates: await import("@/app/api/v1/orgs/[slug]/my/certificates/route"),
        myEnrollments: await import("@/app/api/v1/orgs/[slug]/my/enrollments/route"),
        myReport: await import("@/app/api/v1/orgs/[slug]/my/report/route"),
        programCohorts: await import("@/app/api/v1/orgs/[slug]/programs/[programId]/cohorts/route"),
        program: await import("@/app/api/v1/orgs/[slug]/programs/[programId]/route"),
        programs: await import("@/app/api/v1/orgs/[slug]/programs/route"),
        exportDownload:
          await import("@/app/api/v1/orgs/[slug]/report-exports/[exportId]/download/route"),
        repCertificates: await import("@/app/api/v1/orgs/[slug]/reports/certificates/route"),
        repCohorts: await import("@/app/api/v1/orgs/[slug]/reports/cohorts/route"),
        repCompletion: await import("@/app/api/v1/orgs/[slug]/reports/completion/route"),
        repLearners: await import("@/app/api/v1/orgs/[slug]/reports/learners/route"),
      } as unknown as Record<RouteKey, Module>;
      helpers = await import("../helpers");
      client = await import("@/server/db/client");
      storageConfig = await import("@/server/storage/config");
      const { LocalFileStorage } = await import("@/server/storage/local");
      dir = await mkdtemp(path.join(tmpdir(), "ct-cross-tenant-"));
      const local = new LocalFileStorage({ rootDir: "files", secret: "x".repeat(40), cwd: dir });
      storageConfig.setFileStorageForTests(local);

      admin = new pg.Client({ connectionString: TEST_DB.admin });
      await admin.connect();
      app = new pg.Pool({ connectionString: TEST_DB.app, max: 2 });
      const q = (text: string, values: unknown[] = []) => admin.query(text, values);

      for (const u of Object.values(P)) {
        await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
          u.id,
          u.sub,
          u.email,
          u.name,
        ]);
      }
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [A.id, A.slug, `T10x A ${run}`, P.aOwner.id],
      );
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [B.id, B.slug, `${SECRET} Org`, P.bOwner.id],
      );
      const member = (org: { id: string }, who: Who, role: string) =>
        q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
          org.id,
          P[who].id,
          role,
        ]);
      await member(A, "aOwner", "owner");
      await member(A, "aLearner", "learner");
      await member(B, "bOwner", "owner");
      await member(B, "bCoord", "coordinator");
      await member(B, "bLearner", "learner");

      // A's own program, course and cohort (targets of the body-id tests).
      await q(
        "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,'T10x A program',$3)",
        [ID.programA, A.id, P.aOwner.id],
      );
      await q(
        `INSERT INTO courses (id, organization_id, program_id, name, position, status)
       VALUES ($1,$2,$3,'T10x A course',0,'active')`,
        [ID.courseA, A.id, ID.programA],
      );
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'T10x A cohort','2027-01-01','2027-06-30','active')`,
        [ID.cohortA, A.id, ID.programA],
      );

      // B's records: program -> course -> module, cohort, enrollment, certificate, material.
      await q("BEGIN");
      try {
        // Fixtures only: skip the workflow triggers (as certificate-api.test.ts does).
        await q("SET LOCAL session_replication_role = replica");
        await q(
          "INSERT INTO programs (id, organization_id, name, created_by_user_id, status) VALUES ($1,$2,$3,$4,'active')",
          [ID.programB, B.id, `${SECRET} Program`, P.bCoord.id],
        );
        await q(
          `INSERT INTO courses (id, organization_id, program_id, name, position, status)
         VALUES ($1,$2,$3,$4,0,'active')`,
          [ID.courseB, B.id, ID.programB, `${SECRET} Course`],
        );
        await q(
          `INSERT INTO modules (id, organization_id, course_id, name, position, status)
         VALUES ($1,$2,$3,$4,0,'active')`,
          [ID.moduleB, B.id, ID.courseB, `${SECRET} Module`],
        );
        await q(
          `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,$4, current_date - 400, current_date + 30, 'active')`,
          [ID.cohortB, B.id, ID.programB, `${SECRET} Cohort`],
        );
        await q(
          "INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1,$2,$3,$4)",
          [ID.enrollmentB, B.id, ID.cohortB, P.bLearner.id],
        );
        await q(
          `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                   certificate_number, verification_code, title, issued_at,
                                   expires_at, status, requirements_snapshot)
         VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
                 $6, now() - interval '10 days', NULL, 'valid',
                 '{"version":1,"requirements":[]}'::jsonb)`,
          [
            ID.certificateB,
            B.id,
            ID.enrollmentB,
            P.bLearner.id,
            ID.programB,
            `${SECRET} Certificate`,
          ],
        );
        await q("COMMIT");
      } catch (error) {
        await q("ROLLBACK");
        throw error;
      }
      await q(
        `INSERT INTO materials (id, organization_id, program_id, course_id, title, file_name, mime_type, size_bytes, storage_key)
       VALUES ($1,$2,$3,$4,$5,'guide.pdf','application/pdf',1000,'x')`,
        [ID.materialB, B.id, ID.programB, ID.courseB, `${SECRET} Material`],
      );

      // A READY export of B's coordinator (request -> claim -> complete, as the worker does).
      const c = await app.connect();
      try {
        await c.query("BEGIN");
        await c.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [P.bCoord.id, B.id],
        );
        const r = await c.query(
          "SELECT * FROM app.request_report_export($1, 'organization', 'learners', 'csv', $2::jsonb, NULL)",
          [B.id, JSON.stringify({ page: 1 })],
        );
        await c.query("COMMIT");
        ID.exportB = r.rows[0].export_id as string;
      } finally {
        c.release();
      }
      const claimed = (
        await app.query("SELECT * FROM app.claim_report_export($1::report_export_type[], $2)", [
          ["learners"],
          ID.exportB,
        ])
      ).rows[0];
      const done = (
        await app.query("SELECT * FROM app.complete_report_export($1, $2, $3, $4, $5)", [
          ID.exportB,
          claimed.claim_token,
          1,
          64,
          "b".repeat(64),
        ])
      ).rows[0];
      expect(done.status).toBe("ready");
      await local.put("exports", done.storage_key as string, new Uint8Array(64).fill(65), {
        contentType: "text/csv",
      });
    });

    afterAll(async () => {
      storageConfig?.setFileStorageForTests(undefined);
      await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
      await admin.query("DELETE FROM users WHERE cognito_sub LIKE $1", [`t10x-${run}-%`]);
      await admin.end();
      await app.end();
      await client.closeDb();
      await rm(dir, { recursive: true, force: true });
      await releaseLock();
    });

    it("covers all 33 organization API handlers (no handler is left out of the matrix)", async () => {
      expect(new Set(CASES.map((c) => c.route))).toEqual(new Set(ROUTE_KEYS));
      let exported = 0;
      for (const key of ROUTE_KEYS) {
        const methods = Object.keys(routes[key]).filter((m) =>
          /^(GET|POST|PUT|PATCH|DELETE)$/.test(m),
        );
        exported += methods.length;
        for (const m of methods) {
          expect(
            CASES.some((c) => c.route === key && c.method === m),
            `${m} ${key}`,
          ).toBe(true);
        }
      }
      expect(exported).toBe(33);
      expect(CASES).toHaveLength(33);
    });

    // ----------------------------------------------------------------- controls (before snapshot)

    describe("controls: the targets are real and reachable by their own organization", () => {
      it.each(CASES.filter((c) => c.control))(
        "$method $route as B's own member -> 200",
        async (c) => {
          const r = await run_(c, { as: c.control!, slug: B.slug });
          expect(r.status, `${label(c)}: ${r.text.slice(0, 200)}`).toBe(200);
        },
      );

      it("B's own staff see B's secret records (so the leak checks below are meaningful)", async () => {
        const r = await call("program", "GET", {
          as: "bOwner",
          slug: B.slug,
          params: { programId: ID.programB },
        });
        expect(r.text).toContain(SECRET);
      });

      it("the attacker is a working owner in A (refusals below are about B, not about A's role)", async () => {
        expect((await call("programs", "GET", { as: "aOwner", slug: A.slug })).status).toBe(200);
        expect(
          (
            await call("program", "GET", {
              as: "aOwner",
              slug: A.slug,
              params: { programId: ID.programA },
            })
          ).status,
        ).toBe(200);
        expect((await call("members", "GET", { as: "aOwner", slug: A.slug })).status).toBe(200);
      });
    });

    // ----------------------------------------------------------------- attacks

    describe("attacks by A's owner", () => {
      let before: { a: Record<string, string>; b: Record<string, string> };
      beforeAll(async () => {
        before = { a: await snapshot(A.id), b: await snapshot(B.id) };
      });

      it.each(CASES)(
        "1. B's slug: $method $route -> 404, same as an unknown organization",
        async (c) => {
          const asB = await run_(c, { as: "aOwner", slug: B.slug });
          const unknown = await run_(c, { as: "aOwner", slug: UNKNOWN_SLUG });
          expect(asB.status, label(c)).toBe(404);
          expect(errorOf(asB)).toEqual(errorOf(unknown));
          expectNoLeak(asB, label(c));
        },
      );

      it.each(CASES.filter((c) => c.params || c.route === "materials"))(
        "2. A's slug with B's ids: $method $route -> 404, same as a random id",
        async (c) => {
          const withB = await run_(c, { as: "aOwner", slug: A.slug });
          const random = await run_(c, {
            as: "aOwner",
            slug: A.slug,
            params: randomized(c.params?.()),
            body: c.route === "materials" ? { ...c.body!(), courseId: randomUUID() } : c.body?.(),
          });
          expect(withB.status, `${label(c)}: ${withB.text.slice(0, 200)}`).toBe(404);
          expect(errorOf(withB), label(c)).toEqual(errorOf(random));
          expectNoLeak(withB, label(c));
        },
      );

      it.each([
        {
          what: "enrol B's learner into A's cohort",
          route: "cohortEnrollments" as const,
          method: "POST",
          params: () => ({ cohortId: ID.cohortA }),
          body: (id: string) => ({ userId: id }),
          b: () => P.bLearner.id,
        },
        {
          what: "create a material in A under B's module",
          route: "materials" as const,
          method: "POST",
          params: () => ({}),
          body: (id: string) => ({ courseId: ID.courseA, moduleId: id, title: "X", file: FILE }),
          b: () => ID.moduleB,
        },
        {
          what: "create an A program with B's owner as its assessor",
          route: "programs" as const,
          method: "POST",
          params: () => ({}),
          body: (id: string) => ({
            name: `T10x assessor ${randomUUID().slice(0, 6)}`,
            assessorUserId: id,
          }),
          b: () => P.bOwner.id,
        },
        {
          what: "make B's owner the assessor of A's program",
          route: "program" as const,
          method: "PATCH",
          params: () => ({ programId: ID.programA }),
          body: (id: string) => ({ assessorUserId: id }),
          b: () => P.bOwner.id,
        },
      ])("3. B's id inside A's own request: $what -> refused like a random id", async (t) => {
        const withB = await call(t.route, t.method, {
          as: "aOwner",
          slug: A.slug,
          params: t.params(),
          body: t.body(t.b()),
        });
        const random = await call(t.route, t.method, {
          as: "aOwner",
          slug: A.slug,
          params: t.params(),
          body: t.body(randomUUID()),
        });
        expect(withB.status, `${t.what}: ${withB.text.slice(0, 200)}`).toBeGreaterThanOrEqual(400);
        expect(errorOf(withB), t.what).toEqual(errorOf(random));
        expectNoLeak(withB, t.what);
      });

      it.each([
        { route: "repCompletion" as const, field: "program", b: () => ID.programB },
        { route: "repCompletion" as const, field: "cohort", b: () => ID.cohortB },
        { route: "repCohorts" as const, field: "program", b: () => ID.programB },
        { route: "repCohorts" as const, field: "cohort", b: () => ID.cohortB },
        { route: "repLearners" as const, field: "program", b: () => ID.programB },
        { route: "repLearners" as const, field: "cohort", b: () => ID.cohortB },
        { route: "repCertificates" as const, field: "program", b: () => ID.programB },
        { route: "certificates" as const, field: "program", b: () => ID.programB },
      ])(
        "3. B's id as a filter: $route ?$field=<B> answers exactly like a random id",
        async (t) => {
          const randomId = randomUUID();
          const withB = await call(t.route, "GET", {
            as: "aOwner",
            slug: A.slug,
            query: `?${t.field}=${t.b()}`,
          });
          const random = await call(t.route, "GET", {
            as: "aOwner",
            slug: A.slug,
            query: `?${t.field}=${randomId}`,
          });
          expect(withB.status, withB.text.slice(0, 200)).toBe(random.status);
          // Reports echo the caller's OWN filter value and a generation time: normalize those two.
          const normalize = (text: string, id: string) => {
            const body = JSON.parse(text.split(id).join("<filter>")) as Json;
            if (body.data && typeof body.data === "object") delete body.data.generatedAt;
            if (body.error) delete body.error.requestId;
            return body;
          };
          expect(normalize(withB.text, t.b())).toEqual(normalize(random.text, randomId));
          // Apart from echoing the caller's own filter value, nothing about B appears.
          expectNoLeak({ text: withB.text.split(t.b()).join("<filter>") }, `${t.route}?${t.field}`);
        },
      );

      it("5. nothing in B or A changed: every row of every organization table is identical", async () => {
        const after = { a: await snapshot(A.id), b: await snapshot(B.id) };
        expect(Object.keys(after.b).length).toBeGreaterThan(20);
        const changed = (x: Record<string, string>, y: Record<string, string>) =>
          Object.keys(y).filter((k) => x[k] !== y[k]);
        // Organization B: not a single row added, changed or removed - in any table.
        expect(changed(before.b, after.b), "tables of B that changed").toEqual([]);
        expect(after.b).toEqual(before.b);

        // Organization A: only the attacker's own refused attempts are recorded, in A's own
        // security log (audit_events) and download-attempt counter - nothing else changed.
        expect(changed(before.a, after.a).sort(), "tables of A that changed").toEqual([
          "audit_events",
          "report_download_attempts",
        ]);
        const added = (table: string) => {
          const old = new Set(
            (JSON.parse(before.a[table]) as Json[]).map((r) => JSON.stringify(r)),
          );
          return (JSON.parse(after.a[table]) as Json[]).filter((r) => !old.has(JSON.stringify(r)));
        };
        const events = added("audit_events");
        expect(events.length).toBeGreaterThan(0);
        for (const e of events) {
          expect(e.organization_id).toBe(A.id);
          expect(e.actor_user_id).toBe(P.aOwner.id);
          expect(e.action).toMatch(/_denied$/);
        }
        expect(new Set(events.map((e) => e.action))).toEqual(
          new Set(["certificate.download_denied", "report.export_download_denied"]),
        );
        const attempts = added("report_download_attempts");
        for (const a of attempts) expect(a.organization_id).toBe(A.id);
        // The log keeps the id the attacker TYPED (their own input), but nothing read from B.
        expect(JSON.stringify(events) + JSON.stringify(attempts)).not.toContain(SECRET);
        for (const [table, rows] of Object.entries(after.a)) {
          if (table === "audit_events" || table === "report_download_attempts") continue;
          expect(rows, table).toBe(before.a[table]);
        }
      });
    });
  },
);
