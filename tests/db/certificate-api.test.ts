import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_DB, acquireExpiryJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 11.10: the certificate API end to end - real route handlers, the apiRoute wrapper, the
 * same services as the pages, and the real test database as the restricted app role. Signed
 * session cookies for each role; two organizations; two learners. Checks the HTTP status, the
 * response shape and that nothing secret (verification codes, storage keys, reasons for
 * non-managers) leaks.
 */
describe.skipIf(!hasTestDatabase)("certificate API (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let routes: Record<string, Record<string, Handler>>;
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let docs: typeof import("@/server/training/certificate-documents");
  let storageConfig: typeof import("@/server/storage/config");
  let admin: pg.Client;
  let dir: string;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
    program: string;
  }
  const mkOrg = (x: string): Org => ({
    id: randomUUID(),
    slug: `t1110api-${run}-${x}`,
    program: randomUUID(),
  });
  const A = mkOrg("a");
  const B = mkOrg("b");
  interface Person {
    id: string;
    sub: string;
    email: string;
    name: string;
  }
  const people: Record<string, Person> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);

  async function addPerson(who: string, role: Role | null, org: Org | null) {
    const p = {
      id: randomUUID(),
      sub: `t1110api-${run}-${who}`,
      email: `t1110api-${run}-${who}@example.com`,
      name: `API ${who}`,
    };
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      p.id,
      p.sub,
      p.email,
      p.name,
    ]);
    if (role && org) {
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '3 years')",
        [org.id, p.id, role],
      );
      await q("COMMIT");
    }
    people[who] = p;
  }

  /** A certificate for `who` (administrator fixture; its own cohort and enrollment). */
  async function certificate(
    org: Org,
    who: string,
    o: { expires?: string | null; revoked?: boolean } = {},
  ) {
    const id = randomUUID();
    const cohort = randomUUID();
    const enrollment = randomUUID();
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,$4, current_date - 1000, current_date + 30, 'active')`,
        [cohort, org.id, org.program, `K ${cohort.slice(0, 8)}`],
      );
      await q(
        "INSERT INTO enrollments (id, organization_id, cohort_id, user_id, created_at) VALUES ($1,$2,$3,$4, now() - interval '3 years')",
        [enrollment, org.id, cohort, people[who].id],
      );
      await q(
        `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                   certificate_number, verification_code, title, issued_at,
                                   expires_at, status, requirements_snapshot, revoked_at,
                                   revocation_reason)
         VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
                 'Certificate of Clinical Competence', now() - interval '1 year',
                 CASE WHEN $6::text IS NULL THEN NULL ELSE now() + $6::interval END,
                 $7::text::certificate_status, '{"version":1,"requirements":[]}'::jsonb,
                 CASE WHEN $7::text = 'revoked' THEN now() END,
                 CASE WHEN $7::text = 'revoked' THEN 'Private staff reason' END)`,
        [
          id,
          org.id,
          enrollment,
          people[who].id,
          org.program,
          o.expires === undefined ? "200 days" : o.expires,
          o.revoked ? "revoked" : "valid",
        ],
      );
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
    const row = (
      await q("SELECT certificate_number, verification_code FROM certificates WHERE id = $1", [id])
    ).rows[0];
    return { id, number: row.certificate_number as string, code: row.verification_code as string };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Json = Record<string, any>;
  interface Call {
    as: string | null;
    method?: string;
    slug?: string;
    certificateId?: string;
    query?: string;
    body?: unknown;
    headers?: Record<string, string>;
  }
  async function call(route: string, o: Call) {
    const method = o.method ?? "GET";
    const handler = routes[route][method];
    if (!handler) throw new Error(`${method} ${route} not exported`);
    const headers = new Headers(o.headers);
    if (o.as) {
      const p = people[o.as];
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({
          user: { sub: p.sub, email: p.email, name: p.name, dbUserId: p.id },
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
    const params = {
      slug: o.slug ?? A.slug,
      ...(o.certificateId ? { certificateId: o.certificateId } : {}),
    };
    const res = await handler(req, { params: Promise.resolve(params) });
    const text = await res.text();
    return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Json };
  }

  let mine: Awaited<ReturnType<typeof certificate>>; // learner1, valid
  let mineExpired: Awaited<ReturnType<typeof certificate>>; // learner1, expired
  let mineRevoked: Awaited<ReturnType<typeof certificate>>; // learner1, revoked
  let theirs: Awaited<ReturnType<typeof certificate>>; // learner2
  let otherOrg: Awaited<ReturnType<typeof certificate>>; // org B

  // This file commits certificates that the global expiry job (run by other test files) picks up.
  // Without this lock the job and the clean-up below can deadlock: see certificate-documents.test.ts.
  // Its own step: it only waits its turn. Held until the clean-up is done.
  let releaseExpiryJobLock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    releaseExpiryJobLock = await acquireExpiryJobLock();
  }, 120_000);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    routes = {
      register: await import("@/app/api/v1/orgs/[slug]/certificates/route"),
      detail: await import("@/app/api/v1/orgs/[slug]/certificates/[certificateId]/route"),
      revoke: await import("@/app/api/v1/orgs/[slug]/certificates/[certificateId]/revoke/route"),
      download:
        await import("@/app/api/v1/orgs/[slug]/certificates/[certificateId]/download/route"),
      mine: await import("@/app/api/v1/orgs/[slug]/my/certificates/route"),
      pageDownload: await import("@/app/org/[slug]/certificates/[certificateId]/download/route"),
    } as unknown as Record<string, Record<string, Handler>>;
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    docs = await import("@/server/training/certificate-documents");
    storageConfig = await import("@/server/storage/config");
    const { LocalFileStorage } = await import("@/server/storage/local");
    dir = await mkdtemp(path.join(tmpdir(), "ct-certificate-api-"));
    storageConfig.setFileStorageForTests(
      new LocalFileStorage({ rootDir: "files", secret: "d".repeat(40), cwd: dir }),
    );
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    for (const org of [A, B]) {
      const ownerKey = org === A ? "owner" : "ownerB";
      await addPerson(ownerKey, null, null);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T1110 API ${org.slug}`, people[ownerKey].id],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, people[ownerKey].id],
      );
      await q(
        `INSERT INTO programs (id, organization_id, name, status, certificate_title, certificate_validity_months)
         VALUES ($1,$2,$3,'active','Certificate of Clinical Competence',12)`,
        [org.program, org.id, `Program ${org.slug}`],
      );
    }
    await addPerson("admin", "admin", A);
    await addPerson("coord", "coordinator", A);
    await addPerson("assessor", "assessor", A);
    await addPerson("learner1", "learner", A);
    await addPerson("learner2", "learner", A);
    await addPerson("coordB", "coordinator", B);
    await addPerson("learnerB", "learner", B);
    await addPerson("outsider", null, null);

    mine = await certificate(A, "learner1");
    mineExpired = await certificate(A, "learner1", { expires: "-3 days" });
    mineRevoked = await certificate(A, "learner1", { revoked: true });
    theirs = await certificate(A, "learner2");
    otherOrg = await certificate(B, "learnerB");
  });

  beforeEach(() => {
    docs.certificateDownloadLimiter.reset();
  });

  afterAll(async () => {
    storageConfig.setFileStorageForTests(undefined);
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t1110api-${run}-%`]);
    await admin.end();
    await client.closeDb();
    await rm(dir, { recursive: true, force: true });
    await releaseExpiryJobLock?.();
  });

  /** Nothing secret in a response body. */
  const noSecrets = (text: string) => {
    for (const c of [mine, mineExpired, mineRevoked, theirs, otherOrg]) {
      expect(text).not.toContain(c.code);
      expect(text).not.toContain(c.code.replace(/-/g, ""));
    }
    expect(text).not.toMatch(/verification_?code|storage_?key|stack|SELECT /i);
  };

  // ---------------------------------------------------------------- register
  describe("GET /certificates (register)", () => {
    it("401 signed out; 403 assessor and learner; 404 outsider and another org's coordinator", async () => {
      expect((await call("register", { as: null })).status).toBe(401);
      for (const who of ["assessor", "learner1"]) {
        const res = await call("register", { as: who });
        expect(res.status, who).toBe(403);
        expect(res.body.error.code).toBe("FORBIDDEN");
      }
      for (const who of ["outsider", "coordB"]) {
        const res = await call("register", { as: who });
        expect(res.status, who).toBe(404);
        expect(res.body.error.message).toBe("Organization not found.");
      }
    });

    it("200 for managers: the organization's certificates with paging metadata, nothing secret", async () => {
      for (const who of ["owner", "admin", "coord"]) {
        const res = await call("register", { as: who });
        expect(res.status, who).toBe(200);
        expect(res.body.meta).toEqual({
          page: 1,
          pageSize: 25,
          total: 4,
          hasNext: false,
          hasPrevious: false,
        });
        const ids = res.body.data.map((c: Json) => c.id).sort();
        expect(ids).toEqual([mine.id, mineExpired.id, mineRevoked.id, theirs.id].sort());
        expect(ids).not.toContain(otherOrg.id);
        noSecrets(res.text);
        expect(res.text).not.toContain("Private staff reason");
      }
    });

    it("filters and pages through the API", async () => {
      const revoked = await call("register", { as: "coord", query: "?status=revoked" });
      expect(revoked.body.data.map((c: Json) => c.id)).toEqual([mineRevoked.id]);
      const expired = await call("register", { as: "coord", query: "?status=expired" });
      expect(expired.body.data.map((c: Json) => c.id)).toEqual([mineExpired.id]);
      const valid = await call("register", { as: "coord", query: "?status=valid" });
      expect(valid.body.data.map((c: Json) => c.id).sort()).toEqual([mine.id, theirs.id].sort());
      const byNumber = await call("register", {
        as: "coord",
        query: `?number=${encodeURIComponent(theirs.number)}`,
      });
      expect(byNumber.body.data.map((c: Json) => c.id)).toEqual([theirs.id]);
      const p1 = await call("register", { as: "coord", query: "?pageSize=3&sort=number_asc" });
      const p2 = await call("register", {
        as: "coord",
        query: "?pageSize=3&sort=number_asc&page=2",
      });
      expect(p1.body.meta).toMatchObject({ total: 4, hasNext: true, hasPrevious: false });
      expect(p2.body.meta).toMatchObject({ page: 2, hasNext: false, hasPrevious: true });
      expect(p1.body.data).toHaveLength(3);
      expect(p2.body.data).toHaveLength(1);
      const numbers = [...p1.body.data, ...p2.body.data].map((c: Json) => c.number);
      expect(numbers).toEqual([...numbers].sort());
    });

    it("400 with field errors for invalid filters, pages and unknown parameters", async () => {
      for (const [query, field] of [
        ["?status=bogus", "status"],
        ["?pageSize=101", "pageSize"],
        ["?pageSize=0", "pageSize"],
        ["?page=-1", "page"],
        ["?page=abc", "page"],
        ["?page=5000&pageSize=100", "page"],
        ["?program=not-a-uuid", "program"],
        ["?issuedFrom=2025-02-30", "issuedFrom"],
        ["?issuedFrom=2025-03-01&issuedTo=2025-02-01", "issuedTo"],
        ["?expiresFrom=2025-03-01&expiresTo=2025-02-01", "expiresTo"],
        [`?learner=${"x".repeat(101)}`, "learner"],
        ["?sort=id", "sort"],
        ["?status=all'%20OR%201=1--", "status"],
      ]) {
        const res = await call("register", { as: "coord", query });
        expect(res.status, query).toBe(400);
        expect(res.body.error.code, query).toBe("VALIDATION_FAILED");
        expect(Object.keys(res.body.error.fieldErrors ?? {}), query).toContain(field);
      }
      const unknown = await call("register", { as: "coord", query: "?colour=red" });
      expect(unknown.status).toBe(400);
    });
  });

  // ---------------------------------------------------------------- detail
  describe("GET /certificates/{id} (detail)", () => {
    it("managers: details and history; revoked shows the reason to managers only", async () => {
      const res = await call("detail", { as: "coord", certificateId: mineRevoked.id });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        id: mineRevoked.id,
        number: mineRevoked.number,
        state: "revoked",
        revocation: { reason: "Private staff reason" },
        history: [],
      });
      noSecrets(res.text);
    });

    it("refusals: 403 assessor/learner, 404 unknown or other org's, 400 malformed id", async () => {
      for (const who of ["assessor", "learner1"]) {
        expect((await call("detail", { as: who, certificateId: mine.id })).status, who).toBe(403);
      }
      for (const id of [otherOrg.id, randomUUID()]) {
        const res = await call("detail", { as: "coord", certificateId: id });
        expect(res.status).toBe(404);
        expect(res.body.error.message).toBe("Certificate not found.");
      }
      // B's coordinator asking about A's certificate through B: also just "not found".
      const viaB = await call("detail", { as: "coordB", slug: B.slug, certificateId: mine.id });
      expect(viaB.status).toBe(404);
      expect((await call("detail", { as: "coord", certificateId: "nope" })).status).toBe(400);
    });
  });

  // ---------------------------------------------------------------- revoke
  describe("POST /certificates/{id}/revoke", () => {
    const status = async (id: string) =>
      (await q("SELECT status::text AS s FROM certificates WHERE id = $1", [id])).rows[0].s;

    it("role checks cannot be bypassed: 401, 403 assessor/learner (own too), 404 other org", async () => {
      const c = await certificate(A, "learner2");
      const body = { reason: "Issued in error" };
      expect(
        (await call("revoke", { as: null, method: "POST", certificateId: c.id, body })).status,
      ).toBe(401);
      for (const who of ["assessor", "learner2"]) {
        const res = await call("revoke", { as: who, method: "POST", certificateId: c.id, body });
        expect(res.status, who).toBe(403);
      }
      const other = await call("revoke", {
        as: "coord",
        method: "POST",
        certificateId: otherOrg.id,
        body,
      });
      expect(other.status).toBe(404);
      expect(await status(otherOrg.id)).toBe("valid");
      // A cross-site request is refused before anything else.
      const csrf = await call("revoke", {
        as: "coord",
        method: "POST",
        certificateId: c.id,
        body,
        headers: { origin: "https://evil.example" },
      });
      expect(csrf.status).toBe(403);
      expect(await status(c.id)).toBe("valid");
    });

    it("400 for a missing, short, long or multi-line reason; nothing changes", async () => {
      const c = await certificate(A, "learner2");
      for (const body of [
        undefined,
        {},
        { reason: "" },
        { reason: "abcd" },
        { reason: "x".repeat(501) },
        { reason: "two\nlines here" },
        { reason: 42 },
      ]) {
        const res = await call("revoke", {
          as: "coord",
          method: "POST",
          certificateId: c.id,
          body,
        });
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      expect(await status(c.id)).toBe("valid");
    });

    it("200 once; then 409 'already revoked' and nothing is overwritten", async () => {
      const c = await certificate(A, "learner2");
      const ok = await call("revoke", {
        as: "coord",
        method: "POST",
        certificateId: c.id,
        body: { reason: "Issued to the wrong learner" },
      });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ id: c.id, number: c.number });
      const again = await call("revoke", {
        as: "admin",
        method: "POST",
        certificateId: c.id,
        body: { reason: "A different reason" },
      });
      expect(again.status).toBe(409);
      expect(again.body.error.message).toBe("This certificate has already been revoked.");
      const row = (
        await q("SELECT revocation_reason, revoked_by_user_id FROM certificates WHERE id = $1", [
          c.id,
        ])
      ).rows[0];
      expect(row).toEqual({
        revocation_reason: "Issued to the wrong learner",
        revoked_by_user_id: people.coord.id,
      });
      noSecrets(ok.text + again.text);
    });
  });

  // ---------------------------------------------------------------- download
  describe("GET /certificates/{id}/download", () => {
    it("the learner: own certificate (valid or expired) yes; revoked, another learner's or another org's: 404", async () => {
      for (const c of [mine, mineExpired]) {
        const res = await call("download", { as: "learner1", certificateId: c.id });
        expect(res.status).toBe(200);
        expect(res.body.data.url).toEqual(expect.any(String));
        expect(new Date(res.body.data.expiresAt).getTime()).toBeGreaterThan(Date.now());
        noSecrets(res.text);
        expect(res.text).not.toContain(A.id + "/"); // no storage key
      }
      for (const id of [mineRevoked.id, theirs.id]) {
        const res = await call("download", { as: "learner1", certificateId: id });
        expect(res.status).toBe(404);
        expect(res.body.error.message).toBe("Certificate not found.");
      }
      const otherTenant = await call("download", {
        as: "learner1",
        slug: B.slug,
        certificateId: otherOrg.id,
      });
      expect(otherTenant.status).toBe(404);
      const viaOwnOrg = await call("download", { as: "learner1", certificateId: otherOrg.id });
      expect(viaOwnOrg.status).toBe(404);
    });

    it("managers any certificate (revoked too); assessors never; signed out 401", async () => {
      expect((await call("download", { as: "coord", certificateId: mineRevoked.id })).status).toBe(
        200,
      );
      expect((await call("download", { as: "assessor", certificateId: mine.id })).status).toBe(404);
      expect((await call("download", { as: null, certificateId: mine.id })).status).toBe(401);
    });

    it("the page download route applies the same rules (direct request)", async () => {
      const page = (who: string | null, id: string, slug = A.slug) =>
        call("pageDownload", { as: who, certificateId: id, slug });
      expect((await page("learner1", theirs.id)).status).toBe(404);
      expect((await page("learner1", mineRevoked.id)).status).toBe(404);
      expect((await page("coordB", mine.id)).status).toBe(404);
      expect((await page("coordB", mine.id, B.slug)).status).toBe(404);
    });
  });

  // ---------------------------------------------------------------- my certificates
  describe("GET /my/certificates", () => {
    it("the learner's own certificates only, with the right states and download links", async () => {
      const res = await call("mine", { as: "learner1" });
      expect(res.status).toBe(200);
      const byNumber = Object.fromEntries(res.body.data.map((c: Json) => [c.number, c]));
      expect(Object.keys(byNumber).sort()).toEqual(
        [mine.number, mineExpired.number, mineRevoked.number].sort(),
      );
      expect(byNumber[mine.number]).toMatchObject({
        state: "valid",
        organizationName: `T1110 API ${A.slug}`,
        downloadUrl: expect.stringContaining(`/certificates/${mine.id}/download`),
      });
      expect(byNumber[mineExpired.number].state).toBe("expired");
      expect(byNumber[mineRevoked.number]).toMatchObject({ state: "revoked", downloadUrl: null });
      for (const c of res.body.data) expect(Object.keys(c)).not.toContain("id");
      expect(res.text).not.toContain(theirs.number);
      expect(res.text).not.toContain("Private staff reason");
      noSecrets(res.text);
    });

    it("another learner sees only theirs; staff 403; signed out 401; other org 404", async () => {
      const other = await call("mine", { as: "learner2" });
      expect(other.body.data.map((c: Json) => c.number)).toContain(theirs.number);
      expect(other.text).not.toContain(mine.number);
      for (const who of ["coord", "assessor"]) {
        expect((await call("mine", { as: who })).status, who).toBe(403);
      }
      expect((await call("mine", { as: null })).status).toBe(401);
      expect((await call("mine", { as: "learner1", slug: B.slug })).status).toBe(404);
    });
  });
});
