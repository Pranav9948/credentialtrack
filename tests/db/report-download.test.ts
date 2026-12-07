import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileStorage } from "@/server/storage/file-storage";
import { TEST_DB, acquireExportJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 12.9: secure report downloads end to end on the real test database as the restricted
 * application role, with the local file storage in a temporary folder (docs/stage-12.9-design.md):
 *   - migration 0039: the attempts table and functions are locked down; the old 0036 path is gone;
 *   - the requester (only - R2) downloads CSV, PDF and own-scope exports; owners, admins, other
 *     staff, learners and other tenants get the SAME refusal; forged and guessed ids;
 *   - expiry (before clean-up) and the link cap at the export's expiry;
 *   - fresh authorization AGAIN after the storage check (membership / organization / role removed
 *     meanwhile -> the link is discarded); the link is returned only with its audit row;
 *   - storage: missing file, different size, error, timeout, signing failure (audited, no link);
 *     no transaction is open during the storage call;
 *   - the shared rate limits (30 per user, 300 per organization; simultaneous connections), the
 *     limiter not answering (503), audit once per window;
 *   - the page route (friendly redirects) and the API endpoint;
 *   - clean-up: only expired, exact key, namespace check, idempotent, retries, attempts purge.
 * Fixtures t129-*. Holds the export job lock (the clean-up works across organizations).
 */
describe.skipIf(!hasTestDatabase)("secure report downloads - Stage 12.9 (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let download: typeof import("@/server/exports/download");
  let errors: typeof import("@/server/errors");
  let worker: typeof import("@/lib/report-exports/worker");
  let pgStore: typeof import("@/lib/report-exports/pg-store");
  let exportStorage: typeof import("@/server/exports/storage");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let storageConfig: typeof import("@/server/storage/config");
  let pageRoute: Handler;
  let apiRoute: Handler;
  let admin: pg.Client;
  let app: pg.Pool;
  let releaseLock: () => Promise<void>;
  let dir: string;
  let local: InstanceType<typeof import("@/server/storage/local").LocalFileStorage>;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
  }
  const A: Org = { id: randomUUID(), slug: `t129-${run}-a` };
  const B: Org = { id: randomUUID(), slug: `t129-${run}-b` };
  const C: Org = { id: randomUUID(), slug: `t129-${run}-c` }; // the organization limit
  interface Person {
    id: string;
    sub: string;
    email: string;
    name: string;
    org: Org;
    role: Role;
  }
  const people: Record<string, Person> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const SHA = "b".repeat(64);
  const enrollmentA = randomUUID();
  const silent = { info: () => {}, warn: () => {}, error: () => {} };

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
  async function addPerson(who: string, role: Role | null, org: Org) {
    const p = {
      id: randomUUID(),
      sub: `t129-${run}-${who}`,
      email: `t129-${run}-${who}@example.com`,
      name: `T129 ${who}`,
      org,
      role: (role ?? "learner") as Role,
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
  const actor = (who: string, org?: Org) => ({
    user: { id: people[who].id },
    org: { id: (org ?? people[who].org).id, slug: (org ?? people[who].org).slug },
    role: people[who].role,
  });

  /** SQL as the app role with a person's session. */
  async function as<T = Record<string, unknown>>(
    who: string,
    text: string,
    params: unknown[] = [],
    org?: Org,
  ): Promise<T[]> {
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [people[who].id, (org ?? people[who].org).id],
      );
      const r = await c.query(text, params);
      await c.query("COMMIT");
      return r.rows as T[];
    } catch (error) {
      await c.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      c.release();
    }
  }
  const authorize = (who: string, id: string, org?: Org) =>
    as<{ outcome: string; reason: string | null; storage_key: string | null }>(
      who,
      "SELECT * FROM app.authorize_export_download($1, $2)",
      [(org ?? people[who].org).id, id],
      org,
    );

  let nonce = 0;
  /**
   * A READY export of `who` (request -> claim -> complete, as the worker does), with its file in
   * storage unless `write` is false. Returns the id, key and the recorded size.
   */
  async function ready(
    who: string,
    o: {
      type?: string;
      format?: string;
      size?: number;
      write?: boolean;
      scope?: "own" | "organization";
      enrollment?: string;
    } = {},
  ) {
    const type = o.type ?? "learners";
    const pack = type === "evidence_pack";
    const size = o.size ?? 64;
    const [r] = await as<{ export_id: string }>(
      who,
      "SELECT * FROM app.request_report_export($1, $2, $3, $4, $5::jsonb, $6)",
      [
        people[who].org.id,
        o.scope ?? (type === "my_report" ? "own" : "organization"),
        type,
        o.format ?? (pack ? "zip" : "csv"),
        JSON.stringify(pack ? {} : { page: ++nonce }),
        o.enrollment ?? null,
      ],
    );
    const id = r.export_id;
    const [claimed] = (
      await app.query("SELECT * FROM app.claim_report_export($1::report_export_type[], $2)", [
        [type],
        id,
      ])
    ).rows;
    const [done] = (
      await app.query("SELECT * FROM app.complete_report_export($1, $2, $3, $4, $5)", [
        id,
        claimed.claim_token,
        1,
        size,
        SHA,
      ])
    ).rows;
    expect(done.status).toBe("ready");
    const key = done.storage_key as string;
    if (o.write !== false) {
      await local.put("exports", key, new Uint8Array(size).fill(65), {
        contentType: pack ? "application/zip" : o.format === "pdf" ? "application/pdf" : "text/csv",
      });
    }
    return { id, key, size };
  }
  const exportRow = async (id: string) =>
    (await q("SELECT * FROM report_exports WHERE id = $1", [id])).rows[0];
  /** Every audit event about an export (any organization). */
  const audits = async (id: string) =>
    (
      await q(
        "SELECT action, actor_user_id, organization_id, details FROM audit_events WHERE target_type = 'report_export' AND target_id = $1 ORDER BY created_at, action",
        [id],
      )
    ).rows as {
      action: string;
      actor_user_id: string | null;
      organization_id: string;
      details: Record<string, unknown>;
    }[];
  const actions = async (id: string) => (await audits(id)).map((a) => a.action);
  /** Forget a user's download attempts (each test starts below the limits). */
  const resetAttempts = (org: Org = A) =>
    q("DELETE FROM report_download_attempts WHERE organization_id = $1", [org.id]);
  /** The local storage with some methods replaced. */
  const stub = (over: Partial<FileStorage>): FileStorage =>
    Object.assign(Object.create(local) as FileStorage, over);
  const setMembership = (who: string, status: "active" | "disabled") =>
    replica(() =>
      q("UPDATE memberships SET status = $3 WHERE organization_id = $1 AND user_id = $2", [
        people[who].org.id,
        people[who].id,
        status,
      ]),
    );
  const setOrganization = (org: Org, status: "active" | "suspended") =>
    replica(() => q("UPDATE organizations SET status = $2 WHERE id = $1", [org.id, status]));

  // ------------------------------------------------------------------ HTTP
  async function call(
    which: "page" | "api",
    who: string | null,
    exportId: string,
    o: { slug?: string; query?: string } = {},
  ) {
    const headers = new Headers();
    if (who) {
      const p = people[who];
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({ user: { sub: p.sub, email: p.email, name: p.name, dbUserId: p.id } }),
      );
      headers.set("cookie", `ct_session=${cookies.ct_session}`);
    }
    const req = new NextRequest(`http://localhost:3000/x${o.query ?? ""}`, { headers });
    const handler = which === "page" ? pageRoute : apiRoute;
    const res = await handler(req, {
      params: Promise.resolve({ slug: o.slug ?? (who ? people[who].org.slug : A.slug), exportId }),
    });
    const text = await res.text();
    return {
      status: res.status,
      location: res.headers.get("location"),
      cacheControl: res.headers.get("cache-control"),
      referrer: res.headers.get("referrer-policy"),
      text,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      body: (text ? JSON.parse(text) : null) as Record<string, any> | null,
    };
  }

  beforeAll(async () => {
    releaseLock = await acquireExportJobLock();
    process.env.DATABASE_URL = TEST_DB.app;
    download = await import("@/server/exports/download");
    errors = await import("@/server/errors");
    worker = await import("@/lib/report-exports/worker");
    pgStore = await import("@/lib/report-exports/pg-store");
    exportStorage = await import("@/server/exports/storage");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    storageConfig = await import("@/server/storage/config");
    pageRoute = (await import("@/app/org/[slug]/exports/[exportId]/download/route"))
      .GET as unknown as Handler;
    apiRoute = (await import("@/app/api/v1/orgs/[slug]/report-exports/[exportId]/download/route"))
      .GET as unknown as Handler;
    const { LocalFileStorage } = await import("@/server/storage/local");
    dir = await mkdtemp(path.join(tmpdir(), "ct-download-"));
    local = new LocalFileStorage({ rootDir: "files-root", secret: "e".repeat(40), cwd: dir });
    storageConfig.setFileStorageForTests(local);

    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    app = new pg.Pool({ connectionString: TEST_DB.app, max: 6 });
    // Left over from an interrupted run of an export test file (only these files create exports).
    await q("DELETE FROM report_exports");

    for (const [org, who] of [
      [A, "owner"],
      [B, "ownerB"],
      [C, "ownerC"],
    ] as const) {
      await addPerson(who, null, org);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T129 ${org.slug}`, people[who].id],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, people[who].id],
      );
      people[who].role = "owner";
    }
    await addPerson("admin", "admin", A);
    for (const c of ["coord", "coord2", "coord3", "coord4", "coord5", "lim", "race"]) {
      await addPerson(c, "coordinator", A);
    }
    await addPerson("assessor", "assessor", A);
    await addPerson("learner", "learner", A);
    await addPerson("learner2", "learner", A);
    await addPerson("coordB", "coordinator", B);
    for (let i = 0; i <= 10; i++) await addPerson(`c${i}`, "coordinator", C);

    // The learner's enrollment in A (for their own evidence pack).
    const program = randomUUID();
    const cohort = randomUUID();
    await q(
      "INSERT INTO programs (id, organization_id, name, status) VALUES ($1,$2,'T129 Program','active')",
      [program, A.id],
    );
    await replica(async () => {
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'K','2026-01-01','2026-12-31','active')`,
        [cohort, A.id, program],
      );
      await q(
        "INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1,$2,$3,$4)",
        [enrollmentA, A.id, cohort, people.learner.id],
      );
    });
  }, 60_000);

  beforeEach(async () => {
    download.exportDownloadLimiter.reset();
    await resetAttempts(A);
    await resetAttempts(B);
  });

  afterAll(async () => {
    storageConfig.setFileStorageForTests(undefined);
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, C.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t129-${run}-%`]);
    await admin.end();
    await app.end();
    await client.closeDb();
    await rm(dir, { recursive: true, force: true });
    await releaseLock();
  });

  // ================================================================== migration 0039
  describe("migration 0039: table and function security", () => {
    it("the app role has no privileges on report_download_attempts (forced RLS, functions only)", async () => {
      const { rows } = await q(
        `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
                has_table_privilege('credentialtrack_app', 'public.report_download_attempts', 'SELECT') AS s,
                has_table_privilege('credentialtrack_app', 'public.report_download_attempts', 'INSERT') AS i,
                has_table_privilege('credentialtrack_app', 'public.report_download_attempts', 'UPDATE') AS u,
                has_table_privilege('credentialtrack_app', 'public.report_download_attempts', 'DELETE') AS d
           FROM pg_class c WHERE c.oid = 'public.report_download_attempts'::regclass`,
      );
      expect(rows[0]).toEqual({ rls: true, forced: true, s: false, i: false, u: false, d: false });
      await expect(as("coord", "SELECT * FROM report_download_attempts")).rejects.toMatchObject({
        code: "42501",
      });
      await expect(
        as("coord", "DELETE FROM report_download_attempts WHERE organization_id = $1", [A.id]),
      ).rejects.toMatchObject({ code: "42501" });
    });

    it("functions: SECURITY DEFINER, helper-owned, fixed search_path; only four callable; the old path revoked", async () => {
      const { rows } = await q(
        `SELECT p.proname AS name, p.prosecdef AS definer, p.proowner::regrole::text AS owner,
                p.proconfig AS config,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app,
                COALESCE(p.proacl::text ~ '[{,]=X/', false) AS public_exec
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app'
            AND p.proname IN ('report_export_download_reason', 'authorize_export_download',
                              'record_export_download_link', 'record_export_download_unavailable',
                              'purge_report_download_attempts', 'report_export_download')
          ORDER BY p.proname`,
      );
      expect(rows).toHaveLength(6);
      for (const r of rows) {
        expect(r.definer, r.name).toBe(true);
        expect(r.owner, r.name).toBe("credentialtrack_rls");
        expect(r.config, r.name).toEqual(["search_path=pg_catalog"]);
        expect(r.public_exec, r.name).toBe(false);
      }
      expect(rows.filter((r) => r.app).map((r) => r.name)).toEqual([
        "authorize_export_download",
        "purge_report_download_attempts",
        "record_export_download_link",
        "record_export_download_unavailable",
      ]);
      await expect(
        as("coord", "SELECT * FROM app.report_export_download($1, $2)", [A.id, randomUUID()]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        as("coord", "SELECT app.record_export_download_unavailable($1, $2, 'other')", [
          A.id,
          randomUUID(),
        ]),
      ).rejects.toMatchObject({ code: "22023" });
    });
  });

  // ================================================================== the requester
  describe("the requester downloads (CSV, PDF, own report)", () => {
    it("CSV: a 5-minute link to the stored file; recorded as link issued - never 'downloaded'", async () => {
      const r = await ready("coord");
      const before = Date.now();
      const result = await download.downloadExport(actor("coord"), r.id, local);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const token = result.link.url.split("/").pop()!;
      expect(local.verifyDownloadToken(token)).toMatchObject({
        ok: true,
        claims: {
          key: r.key,
          // Stage 12.10: export files live in their own area.
          area: "exports",
          contentType: "text/csv; charset=utf-8",
          disposition: "attachment",
          fileName: expect.stringMatching(/^credentialtrack-learners-t129-.+\.csv$/),
        },
      });
      expect(result.link.url).not.toContain(r.key.split("/")[1]);
      // At most 5 minutes after the link was made (made between `before` and now).
      const expiresAt = result.link.expiresAt.getTime();
      expect(expiresAt - before).toBeGreaterThan(290_000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
      const events = await audits(r.id);
      const issued = events.filter((e) => e.action === "report.export_download_link_issued");
      expect(issued).toHaveLength(1);
      expect(issued[0]).toMatchObject({
        actor_user_id: people.coord.id,
        organization_id: A.id,
        details: {
          report: "learners",
          format: "csv",
          linkExpiresAt: result.link.expiresAt.toISOString().replace(".000Z", "Z"),
        },
      });
      expect(events.map((e) => e.action)).not.toContain("report.export_downloaded");
    });

    it("PDF and the learner's own report: right content type; staff cannot take the learner's", async () => {
      const pdf = await ready("coord2", { type: "cohorts", format: "pdf" });
      const p = await download.downloadExport(actor("coord2"), pdf.id, local);
      expect(p.ok && local.verifyDownloadToken(p.link.url.split("/").pop()!)).toMatchObject({
        ok: true,
        claims: { contentType: "application/pdf" },
      });
      // The learner's own evidence pack (scope "own", their enrollment): the learner downloads
      // it; staff and another learner cannot.
      const own = await ready("learner", {
        type: "evidence_pack",
        scope: "own",
        enrollment: enrollmentA,
      });
      const mine = await download.downloadExport(actor("learner"), own.id, local);
      expect(mine.ok && local.verifyDownloadToken(mine.link.url.split("/").pop()!)).toMatchObject({
        ok: true,
        claims: { contentType: "application/zip" },
      });
      for (const who of ["owner", "admin", "coord", "learner2"]) {
        expect((await authorize(who, own.id))[0], who).toMatchObject({
          outcome: "denied",
          reason: "not_requester",
        });
        expect(await download.downloadExport(actor(who), own.id, local), who).toEqual({
          ok: false,
          refusal: "not_found",
        });
      }
    });
  });

  // ================================================================== refusals
  describe("authorization and tenant isolation (the same answer for everything)", () => {
    it("owners, admins, other coordinators, assessors, learners: not_found; audited as not_requester", async () => {
      const r = await ready("coord");
      for (const who of ["owner", "admin", "coord2", "assessor", "learner"]) {
        expect(await download.downloadExport(actor(who), r.id, local), who).toEqual({
          ok: false,
          refusal: "not_found",
        });
      }
      const denied = (await audits(r.id)).filter(
        (e) => e.action === "report.export_download_denied",
      );
      expect(denied.map((e) => e.details)).toEqual(Array(5).fill({ reason: "not_requester" }));
      expect(await actions(r.id)).not.toContain("report.export_download_link_issued");
    });

    it("another tenant: nothing about A is revealed or touched; guessed and forged ids", async () => {
      const r = await ready("coord");
      // B's coordinator asking in B: an unknown id there (audited in B only).
      expect(await download.downloadExport(actor("coordB"), r.id, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      // ...claiming to be in A (a forged organization in the request context): not a requester.
      expect(await download.downloadExport(actor("coordB", A), r.id, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      // A random id, a malformed id: the same answer.
      expect(await download.downloadExport(actor("coord"), randomUUID(), local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      expect(await download.downloadExport(actor("coord"), "../../etc", local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      const events = await audits(r.id);
      expect(events.find((e) => e.organization_id === B.id)).toMatchObject({
        action: "report.export_download_denied",
        details: { reason: "not_found" },
        actor_user_id: people.coordB.id,
      });
      // A's session but asking about B's organization: the database returns nothing at all.
      expect(
        await as("coord", "SELECT * FROM app.authorize_export_download($1, $2)", [B.id, r.id]),
      ).toEqual([]);
      expect(events.map((e) => e.action)).not.toContain("report.export_download_link_issued");
    });

    it("expired (even before clean-up) and not ready: not_found, with the reason recorded", async () => {
      const r = await ready("coord3");
      await replica(() =>
        q(
          `UPDATE report_exports SET started_at = started_at - interval '8 days',
                  completed_at = completed_at - interval '8 days', expires_at = expires_at - interval '8 days'
            WHERE id = $1`,
          [r.id],
        ),
      );
      expect((await exportRow(r.id)).status).toBe("ready");
      expect(await download.downloadExport(actor("coord3"), r.id, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      const [queuedRow] = await as<{ export_id: string }>(
        "coord3",
        "SELECT * FROM app.request_report_export($1, 'organization', 'learners', 'csv', $2::jsonb, NULL)",
        [A.id, JSON.stringify({ page: ++nonce })],
      );
      expect(await download.downloadExport(actor("coord3"), queuedRow.export_id, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      expect((await audits(r.id)).at(-1)?.details).toEqual({ reason: "expired" });
      expect((await audits(queuedRow.export_id)).at(-1)?.details).toEqual({ reason: "not_ready" });
      await replica(() =>
        q(
          `UPDATE report_exports SET status = 'failed', failure_code = 'internal', completed_at = now(),
                  claim_token = NULL, next_attempt_at = NULL WHERE id = $1`,
          [queuedRow.export_id],
        ),
      );
    });

    it("D8: role, membership and organization removed are told apart (internally)", async () => {
      const roleCase = await ready("coord4");
      await replica(() =>
        q("UPDATE memberships SET role = 'assessor' WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          people.coord4.id,
        ]),
      );
      try {
        expect(await authorize("coord4", roleCase.id)).toMatchObject([
          { outcome: "denied", reason: "role_not_permitted" },
        ]);
      } finally {
        await replica(() =>
          q(
            "UPDATE memberships SET role = 'coordinator' WHERE organization_id = $1 AND user_id = $2",
            [A.id, people.coord4.id],
          ),
        );
      }
      await setMembership("coord4", "disabled");
      try {
        expect(await authorize("coord4", roleCase.id)).toMatchObject([
          { outcome: "denied", reason: "membership_inactive" },
        ]);
      } finally {
        await setMembership("coord4", "active");
      }
      await setOrganization(A, "suspended");
      try {
        expect(await authorize("coord4", roleCase.id)).toMatchObject([
          { outcome: "denied", reason: "organization_inactive" },
        ]);
      } finally {
        await setOrganization(A, "active");
      }
      expect(await authorize("coord4", roleCase.id)).toMatchObject([{ outcome: "allowed" }]);
    });
  });

  // ================================================================== T2 and the link cap
  describe("authorized again after the storage check; the link never outlives the export", () => {
    it("membership disabled / organization suspended DURING the storage check: link discarded", async () => {
      for (const change of ["membership", "organization"] as const) {
        const r = await ready("coord5");
        const storage = stub({
          head: async (area, key, options) => {
            if (change === "membership") await setMembership("coord5", "disabled");
            else await setOrganization(A, "suspended");
            return local.head(area, key, options);
          },
        });
        try {
          expect(await download.downloadExport(actor("coord5"), r.id, storage), change).toEqual({
            ok: false,
            refusal: "not_found",
          });
        } finally {
          await setMembership("coord5", "active");
          await setOrganization(A, "active");
        }
        const events = await audits(r.id);
        expect(events.map((e) => e.action)).not.toContain("report.export_download_link_issued");
        expect(events.at(-1)).toMatchObject({
          action: "report.export_download_denied",
          details: {
            reason: change === "membership" ? "membership_inactive" : "organization_inactive",
          },
        });
      }
    });

    it("an export expiring in 60 s gets a link that ends with it; under a second: refused", async () => {
      const r = await ready("coord");
      await replica(() =>
        q(
          `UPDATE report_exports
              SET completed_at = now() - interval '7 days' + interval '60 seconds',
                  expires_at = now() - interval '7 days' + interval '60 seconds' + interval '7 days',
                  started_at = now() - interval '7 days'
            WHERE id = $1`,
          [r.id],
        ),
      );
      const expires = ((await exportRow(r.id)).expires_at as Date).getTime();
      const result = await download.downloadExport(actor("coord"), r.id, local);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.link.expiresAt.getTime()).toBeLessThanOrEqual(expires);
      expect(result.link.expiresAt.getTime()).toBeGreaterThan(expires - 1_000);

      const soon = await ready("coord");
      await replica(() =>
        q(
          `UPDATE report_exports
              SET completed_at = now() - interval '7 days' + interval '300 milliseconds',
                  expires_at = now() - interval '7 days' + interval '300 milliseconds' + interval '7 days',
                  started_at = now() - interval '7 days'
            WHERE id = $1`,
          [soon.id],
        ),
      );
      expect(await download.downloadExport(actor("coord"), soon.id, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      expect(await actions(soon.id)).not.toContain("report.export_download_link_issued");
    });

    it("a link longer than allowed is refused by the database (T2) and discarded", async () => {
      const r = await ready("coord");
      const storage = stub({
        createDownloadLink: async (input) => ({
          ...(await local.createDownloadLink(input)),
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
      });
      expect(await download.downloadExport(actor("coord"), r.id, storage)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      expect((await audits(r.id)).at(-1)).toMatchObject({
        action: "report.export_download_denied",
        details: { reason: "expired" },
      });
    });

    it("fail closed: if recording the link fails, no link is returned", async () => {
      const r = await ready("coord");
      const storage = stub({
        createDownloadLink: async (input) => ({
          ...(await local.createDownloadLink(input)),
          expiresAt: new Date(Number.NaN), // T2 cannot record it
        }),
      });
      await expect(download.downloadExport(actor("coord"), r.id, storage)).rejects.toBeInstanceOf(
        errors.AppError,
      );
      expect(await actions(r.id)).not.toContain("report.export_download_link_issued");
    });

    it("no transaction is open during the storage call (the limiter is free for others)", async () => {
      const r = await ready("coord");
      let other: string | undefined;
      const storage = stub({
        head: async (area, key, options) => {
          // Another user of the same organization passes T1 meanwhile (it would wait for the
          // organization's limiter lock if T1 of this download were still open).
          const c = await app.connect();
          try {
            await c.query("BEGIN");
            await c.query("SET LOCAL lock_timeout = '1s'");
            await c.query(
              "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
              [people.coord2.id, A.id],
            );
            other = (
              await c.query("SELECT outcome FROM app.authorize_export_download($1, $2)", [
                A.id,
                randomUUID(),
              ])
            ).rows[0].outcome;
            await c.query("COMMIT");
          } finally {
            c.release();
          }
          return local.head(area, key, options);
        },
      });
      expect((await download.downloadExport(actor("coord"), r.id, storage)).ok).toBe(true);
      expect(other).toBe("denied");
    });
  });

  // ================================================================== storage failures
  describe("storage problems: audited, no link, friendly result", () => {
    it("missing file and different size: not_found; storage error, timeout, signing failure: unavailable", async () => {
      const cases: {
        name: string;
        setup: (r: { key: string }) => Promise<FileStorage>;
        refusal: string;
        reason: string;
        timeoutMs?: number;
      }[] = [
        {
          name: "missing",
          setup: async (r) => {
            await local.delete("exports", r.key);
            return local;
          },
          refusal: "not_found",
          reason: "file_missing",
        },
        {
          name: "mismatch",
          setup: async (r) => {
            await local.put("exports", r.key, new Uint8Array(3), { contentType: "text/csv" });
            return local;
          },
          refusal: "not_found",
          reason: "file_mismatch",
        },
        {
          name: "error",
          setup: async () =>
            stub({
              head: async () => {
                throw new Error("ECONNRESET s3://bucket/secret-key");
              },
            }),
          refusal: "unavailable",
          reason: "error",
        },
        {
          name: "timeout",
          setup: async () =>
            stub({
              head: (_a, _k, o) =>
                new Promise((_, rej) =>
                  o?.signal?.addEventListener("abort", () => rej(o.signal!.reason)),
                ),
            }),
          refusal: "unavailable",
          reason: "timeout",
          timeoutMs: 100,
        },
        {
          name: "signing",
          setup: async () =>
            stub({
              createDownloadLink: async () => {
                throw new Error("bad private key");
              },
            }),
          refusal: "unavailable",
          reason: "link_failed",
        },
      ];
      for (const c of cases) {
        const r = await ready("coord2");
        const storage = await c.setup(r);
        const started = Date.now();
        const result = await download.downloadExport(actor("coord2"), r.id, storage, {
          timeoutMs: c.timeoutMs,
        });
        expect(result, c.name).toEqual({ ok: false, refusal: c.refusal });
        if (c.timeoutMs) expect(Date.now() - started).toBeLessThan(3_000);
        const events = await audits(r.id);
        expect(
          events.map((e) => e.action),
          c.name,
        ).not.toContain("report.export_download_link_issued");
        expect(events.at(-1), c.name).toEqual({
          action: "report.export_download_storage_unavailable",
          actor_user_id: people.coord2.id,
          organization_id: A.id,
          details: { reason: c.reason, report: "learners", format: "csv" },
        });
        expect(JSON.stringify(events)).not.toMatch(/secret-key|bad private key|ECONNRESET/);
      }
    });

    it("storage not configured: UnavailableError (503)", async () => {
      const r = await ready("coord2");
      await expect(download.downloadExport(actor("coord2"), r.id, null)).rejects.toBeInstanceOf(
        errors.UnavailableError,
      );
    });

    it("the storage-problem event is only for the caller's OWN export", async () => {
      const r = await ready("coord");
      expect(
        (
          await as<{ ok: boolean }>(
            "coord2",
            "SELECT app.record_export_download_unavailable($1, $2, 'error') AS ok",
            [A.id, r.id],
          )
        )[0].ok,
      ).toBe(false);
      expect(await actions(r.id)).not.toContain("report.export_download_storage_unavailable");
    });
  });

  // ================================================================== rate limits
  describe("shared rate limits (PostgreSQL, all instances)", () => {
    it("30 attempts per user in 10 minutes; audited once per window; the window slides", async () => {
      const id = randomUUID();
      for (let i = 0; i < 30; i++) {
        expect((await authorize("lim", id))[0].outcome).toBe("denied");
      }
      for (let i = 0; i < 3; i++) {
        expect(await authorize("lim", id)).toMatchObject([
          { outcome: "rate_limited", reason: "user", storage_key: null },
        ]);
      }
      const limited = (await audits(id)).filter(
        (e) => e.action === "report.export_download_rate_limited",
      );
      expect(limited).toEqual([
        {
          action: "report.export_download_rate_limited",
          actor_user_id: people.lim.id,
          organization_id: A.id,
          details: { limit: "user" },
        },
      ]);
      // Other users are not affected; the service reports it.
      expect((await authorize("coord", id))[0].outcome).toBe("denied");
      expect(await download.downloadExport(actor("lim"), id, local)).toEqual({
        ok: false,
        refusal: "rate_limited",
        limit: "user",
      });
      // Attempts older than 10 minutes no longer count.
      await q(
        "UPDATE report_download_attempts SET attempted_at = attempted_at - interval '11 minutes' WHERE user_id = $1",
        [people.lim.id],
      );
      expect((await authorize("lim", id))[0].outcome).toBe("denied");
    });

    it("300 attempts per organization (any users); B is unaffected", async () => {
      const id = randomUUID();
      for (let i = 0; i < 10; i++) {
        const rows = await as<{ outcome: string }>(
          `c${i}`,
          `SELECT a.outcome FROM generate_series(1, 30) g
             CROSS JOIN LATERAL app.authorize_export_download($1, CASE WHEN g > 0 THEN $2::uuid END) a`,
          [C.id, id],
        );
        expect(rows.map((r) => r.outcome)).toEqual(Array(30).fill("denied"));
      }
      expect(await authorize("c10", id)).toMatchObject([
        { outcome: "rate_limited", reason: "organization" },
      ]);
      expect((await authorize("coordB", id))[0].outcome).toBe("denied");
      expect(
        (await audits(id)).filter((e) => e.action === "report.export_download_rate_limited"),
      ).toMatchObject([{ organization_id: C.id, details: { limit: "organization" } }]);
      await resetAttempts(C);
    });

    it("simultaneous attempts on separate connections cannot pass the limit", async () => {
      await q(
        "INSERT INTO report_download_attempts (organization_id, user_id) SELECT $1, $2 FROM generate_series(1, 29)",
        [A.id, people.race.id],
      );
      const id = randomUUID();
      const open = async () => {
        const c = await app.connect();
        await c.query("BEGIN");
        await c.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [people.race.id, A.id],
        );
        return c;
      };
      const first = await open();
      const second = await open();
      try {
        const one = await first.query("SELECT outcome FROM app.authorize_export_download($1, $2)", [
          A.id,
          id,
        ]);
        const pid = (await second.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const pending = second.query("SELECT outcome FROM app.authorize_export_download($1, $2)", [
          A.id,
          id,
        ]);
        for (let i = 0; i < 200; i++) {
          const { rows } = await q("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [
            pid,
          ]);
          if (rows[0]?.wait_event_type === "Lock") break;
          await new Promise((r) => setTimeout(r, 25));
        }
        await first.query("COMMIT");
        const two = await pending;
        await second.query("COMMIT");
        expect(one.rows[0].outcome).toBe("denied"); // the 30th
        expect(two.rows[0].outcome).toBe("rate_limited"); // the 31st
      } finally {
        first.release();
        second.release();
      }
      expect(
        (
          await q("SELECT count(*)::int AS n FROM report_download_attempts WHERE user_id = $1", [
            people.race.id,
          ])
        ).rows[0].n,
      ).toBe(30);
    });

    it("the limiter not answering (its lock held) is a temporary error - never a bypass", async () => {
      const r = await ready("coord");
      const holder = new pg.Client({ connectionString: TEST_DB.admin });
      await holder.connect();
      try {
        await holder.query(
          "SELECT pg_advisory_lock(hashtextextended('credentialtrack.report_downloads:' || $1, 0))",
          [A.id],
        );
        const started = Date.now();
        await expect(download.downloadExport(actor("coord"), r.id, local)).rejects.toBeInstanceOf(
          errors.UnavailableError,
        );
        expect(Date.now() - started).toBeLessThan(9_000);
      } finally {
        await holder.end();
      }
      expect(await actions(r.id)).not.toContain("report.export_download_link_issued");
    }, 20_000);
  });

  // ================================================================== routes
  describe("the page route and the API endpoint", () => {
    it("page: 302 to the link (no-store, no-referrer); refusals: 303 back with a fixed notice", async () => {
      const r = await ready("coord");
      const ok = await call("page", "coord", r.id);
      expect(ok.status).toBe(302);
      expect(ok.location).toContain("/api/files/local/");
      expect(ok.cacheControl).toBe("no-store");
      expect(ok.referrer).toBe("no-referrer");

      const staff = await call("page", "admin", r.id);
      expect(staff.status).toBe(303);
      expect(new URL(staff.location!).pathname + new URL(staff.location!).search).toBe(
        `/org/${A.slug}/reports/exports?download=unavailable`,
      );
      const learner = await call("page", "learner", r.id);
      expect(learner.location).toContain(
        `/org/${A.slug}/my-report?download=unavailable#evidence-packs`,
      );
      const guessed = await call("page", "coord", randomUUID());
      expect(guessed.location).toContain("download=unavailable");
      const assessor = await call("page", "assessor", r.id);
      expect(assessor.status).toBe(404);
      expect((await call("page", null, r.id)).status).toBe(401);
      // Not a member of B: plain 404 (the organization is not revealed either).
      expect((await call("page", "coord", r.id, { slug: B.slug })).status).toBe(404);
      for (const res of [ok, staff, learner, guessed]) expect(res.text).not.toContain(r.key);
    });

    it("page: storage problems and limits come back as 'busy' and 'limited'", async () => {
      const r = await ready("coord2");
      storageConfig.setFileStorageForTests(
        stub({
          head: async () => {
            throw new Error("down");
          },
        }),
      );
      try {
        expect((await call("page", "coord2", r.id)).location).toContain("download=busy");
      } finally {
        storageConfig.setFileStorageForTests(local);
      }
      await q(
        "INSERT INTO report_download_attempts (organization_id, user_id) SELECT $1, $2 FROM generate_series(1, 30)",
        [A.id, people.coord2.id],
      );
      expect((await call("page", "coord2", r.id)).location).toContain("download=limited");
    });

    it("API: { url, expiresAt } for the requester; the SAME 404 for every inaccessible export", async () => {
      const r = await ready("coord");
      const ok = await call("api", "coord", r.id);
      expect(ok.status).toBe(200);
      expect(ok.cacheControl).toBe("no-store");
      expect(ok.body!.data.url).toContain("/api/files/local/");
      expect(new Date(ok.body!.data.expiresAt).getTime()).toBeGreaterThan(Date.now());
      expect(ok.text).not.toContain(r.key);

      const refusals = [
        await call("api", "admin", r.id),
        await call("api", "owner", r.id),
        await call("api", "learner", r.id),
        await call("api", "coord", randomUUID()),
        await call("api", "coord", "not-a-uuid"),
        await call("api", "coordB", r.id),
      ];
      for (const res of refusals) {
        expect(res.status).toBe(404);
        expect(res.body!.error.message).toBe("Export not found.");
      }
      expect(
        new Set(refusals.map((x) => JSON.stringify({ ...x.body!.error, requestId: 0 }))).size,
      ).toBe(1);
      expect((await call("api", null, r.id)).status).toBe(401);
      expect((await call("api", "coord", r.id, { query: "?userId=x" })).status).toBe(400);
    });

    it("API: 429 at the limit, 503 when storage is down; page and API share one budget", async () => {
      const r = await ready("coord3");
      await q(
        "INSERT INTO report_download_attempts (organization_id, user_id) SELECT $1, $2 FROM generate_series(1, 29)",
        [A.id, people.coord3.id],
      );
      expect((await call("page", "coord3", r.id)).status).toBe(302); // the 30th
      const limited = await call("api", "coord3", r.id);
      expect(limited.status).toBe(429);
      await resetAttempts(A);
      storageConfig.setFileStorageForTests(
        stub({
          head: async () => {
            throw new Error("down");
          },
        }),
      );
      try {
        const busy = await call("api", "coord3", r.id);
        expect(busy.status).toBe(503);
        expect(busy.text).not.toMatch(/\bdown\b|stack|Error:/);
      } finally {
        storageConfig.setFileStorageForTests(local);
      }
    });
  });

  // ================================================================== clean-up
  describe("expired-file clean-up", () => {
    const deps = (over: Partial<Parameters<typeof worker.runExportCleanup>[0]> = {}) => ({
      store: pgStore.createPgExportStore(app),
      storage: exportStorage.exportFileStorage(local),
      log: silent,
      ...over,
    });
    const expire = (id: string) =>
      replica(() =>
        q(
          `UPDATE report_exports SET started_at = started_at - interval '8 days',
                  completed_at = completed_at - interval '8 days', expires_at = expires_at - interval '8 days'
            WHERE id = $1`,
          [id],
        ),
      );

    it("deletes exactly the expired file; keeps rows, audit and every other file; idempotent", async () => {
      const due = await ready("coord");
      const fresh = await ready("coord");
      const elsewhere = await ready("coordB");
      await expire(due.id);
      // A material / certificate PDF ("files" area): clean-up never touches that area.
      const unrelated = `${A.id}/${randomUUID()}`;
      await local.put("files", unrelated, new Uint8Array([1]), { contentType: "text/csv" });

      const first = await worker.runExportCleanup(deps());
      expect(first).toMatchObject({ deleteFailures: 0, stoppedBecause: "done" });
      expect(await local.head("exports", due.key)).toBeNull();
      for (const key of [fresh.key, elsewhere.key]) {
        expect(await local.head("exports", key), key).not.toBeNull();
      }
      expect(await local.head("files", unrelated)).not.toBeNull();
      const row = await exportRow(due.id);
      expect(row).toMatchObject({ status: "expired", storage_key: due.key });
      expect(row.file_deleted_at).not.toBeNull();
      const second = await worker.runExportCleanup(deps());
      expect(second).toMatchObject({ deleted: 0, deleteFailures: 0 });
      const events = (await actions(due.id)).filter((a) => /expired|deleted/.test(a));
      expect(events).toEqual(["report.export_expired", "report.export_deleted"]);
      // Downloads stay refused.
      expect(await download.downloadExport(actor("coord"), due.id, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
    });

    it("never deletes a key outside the export's organization; a failed or timed-out delete is retried", async () => {
      const due = await ready("coord");
      await expire(due.id);
      const errorsLogged: Record<string, unknown>[] = [];
      const log = { ...silent, error: (f: Record<string, unknown>) => void errorsLogged.push(f) };
      const store = pgStore.createPgExportStore(app);
      const lying = {
        ...store,
        expire: async (n: number) =>
          (await store.expire(n)).map((x) => ({ ...x, organizationId: B.id })),
      };
      const mismatch = await worker.runExportCleanup(deps({ store: lying, log }));
      expect(mismatch.deleteFailures).toBeGreaterThanOrEqual(1);
      expect(errorsLogged).toContainEqual({ exportId: due.id, code: "key_namespace_mismatch" });
      expect(await local.head("exports", due.key)).not.toBeNull();

      const timedOut = await worker.runExportCleanup(
        deps({
          storage: {
            put: async () => {},
            delete: async () => {
              throw Object.assign(new Error("slow"), { name: "TimeoutError" });
            },
          },
        }),
      );
      expect(timedOut.deleteFailures).toBeGreaterThanOrEqual(1);
      expect((await exportRow(due.id)).file_deleted_at).toBeNull();

      await worker.runExportCleanup(deps()); // retried
      expect(await local.head("exports", due.key)).toBeNull();
      expect((await exportRow(due.id)).file_deleted_at).not.toBeNull();
    });

    it("purges download attempts older than the window (and only those)", async () => {
      await q(
        `INSERT INTO report_download_attempts (organization_id, user_id, attempted_at)
         VALUES ($1, $2, now() - interval '11 minutes'), ($1, $2, now())`,
        [A.id, people.coord.id],
      );
      await worker.runExportCleanup(deps());
      const { rows } = await q(
        "SELECT attempted_at > now() - interval '10 minutes' AS recent FROM report_download_attempts WHERE user_id = $1",
        [people.coord.id],
      );
      expect(rows).toEqual([{ recent: true }]);
      await expect(
        as("coord", "SELECT app.purge_report_download_attempts(0)"),
      ).rejects.toMatchObject({ code: "22023" });
    });
  });

  // ================================================================== audit privacy
  it("no Stage 12.9 audit event contains a link, token, key, file name, email or message", async () => {
    const { rows } = await q(
      `SELECT a.action, a.details::text AS details FROM audit_events a
        WHERE a.organization_id = ANY($1) AND a.action LIKE 'report.export_download%'`,
      [[A.id, B.id, C.id]],
    );
    expect(rows.length).toBeGreaterThan(20);
    const keys = (
      await q("SELECT storage_key FROM report_exports WHERE organization_id = ANY($1)", [
        [A.id, B.id],
      ])
    ).rows
      .map((r) => r.storage_key as string | null)
      .filter(Boolean) as string[];
    for (const r of rows) {
      expect(r.details).not.toMatch(
        /api\/files|Signature|v1\.|credentialtrack-|@example\.com|http/,
      );
      for (const key of keys) expect(r.details).not.toContain(key.split("/")[1]);
    }
  });
});
