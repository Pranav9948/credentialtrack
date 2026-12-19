import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_DB, acquireExpiryJobLock, acquireExportJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 12.5: CSV exports end to end on the real database as the application role, with the
 * existing local file storage in a temporary folder:
 *   - each of the six CSVs has the dashboard's rows (same loaders' numbers), across pages;
 *   - formula injection in real names; UTF-8 BOM; no internal ids, codes or private text;
 *   - permissions (assessor / learner / another organization / a lied-about role);
 *   - a request: small -> built during the request (report.exported, mode sync); filtered learner
 *     export -> background worker; limits; the downloaded file is the stored file;
 *   - downloads: the requester only; audits contain no report data.
 *
 * Organization R:
 *   P1 `Alpha, "Clinical"` (requires course "Foundations"), K1 `=Cohort+1` (2026)
 *   l1 `=HYPERLINK("http://evil.test","click")` - approved 600 classroom (by coord), course
 *      completed, certificate
 *   l2 `Zoë Ünïcode` - pending 60, rejected 30 (reviewed by a former member)
 *   l3 former member (no membership) - enrolled
 *   230 bulk learners in K1 (paging: 3 pages of 100)
 * Organization B: a coordinator (the other tenant).
 */
describe.skipIf(!hasTestDatabase)("CSV exports (real database)", () => {
  let csv: typeof import("@/server/exports/csv-reports");
  let requests: typeof import("@/server/exports/requests");
  let download: typeof import("@/server/exports/download");
  let reports: typeof import("@/server/training/reports");
  let errors: typeof import("@/server/errors");
  let worker: typeof import("@/lib/report-exports/worker");
  let builders: typeof import("@/server/exports/builders");
  let pgStore: typeof import("@/lib/report-exports/pg-store");
  let admin: pg.Client;
  let workerPool: pg.Pool;
  // Export jobs, then the expiry job (lock order: tests/db/test-db.ts). The bulk learners are in a
  // cohort that ends on a fixed date, which the cross-organization reminder job would see.
  const releases: (() => Promise<void>)[] = [];
  let dir: string;
  let local: InstanceType<typeof import("@/server/storage/local").LocalFileStorage>;
  let files: ReturnType<typeof import("@/server/exports/storage").exportFileStorage>;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
  }
  const R: Org = { id: randomUUID(), slug: `t125-${run}-r` };
  const B: Org = { id: randomUUID(), slug: `t125-${run}-b` };
  const people: Record<string, { id: string; org: Org; role: Role | null }> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const actor = (who: string, role?: Role, org?: Org) => ({
    user: { id: people[who].id },
    org: { id: (org ?? people[who].org).id, slug: (org ?? people[who].org).slug },
    role: (role ?? people[who].role) as Role,
  });
  const P1 = randomUUID();
  const K1 = randomUUID();
  const [e1, e2, e3] = [randomUUID(), randomUUID(), randomUUID()];
  const INJECTION = '=HYPERLINK("http://evil.test","click")';
  const BULK = 230;
  const silent = { info: () => {}, warn: () => {}, error: () => {} };
  const ids: string[] = [R.id, B.id, P1, K1, e1, e2, e3];
  let certificateCode = "";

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
  async function addPerson(who: string, role: Role | null, org: Org, name = `T125 ${who}`) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t125-${run}-${who}`,
      `t125-${run}-${who}@example.com`,
      name,
    ]);
    if (role) {
      await replica(() =>
        q(
          "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '3 years')",
          [org.id, id, role],
        ),
      );
    }
    people[who] = { id, org, role };
    ids.push(id);
  }

  /** Minimal RFC 4180 parser (the BOM must be first). */
  function parseCsv(bytes: Uint8Array): string[][] {
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    expect(text.startsWith("﻿")).toBe(true);
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let quoted = false;
    for (let i = 1; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") {
        row.push(cell);
        cell = "";
      } else if (c === "\r" && text[i + 1] === "\n") {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = "";
        i++;
      } else cell += c;
    }
    expect(cell).toBe("");
    expect(row).toEqual([]); // every line ended with CRLF
    return rows;
  }
  const column = (rows: string[][], name: string) => {
    const at = rows[0].indexOf(name);
    expect(at, name).toBeGreaterThanOrEqual(0);
    return rows.slice(1).map((r) => r[at]);
  };
  const audits = async (exportId: string) =>
    (
      await q(
        "SELECT action, actor_user_id, details FROM audit_events WHERE target_type = 'report_export' AND target_id = $1 ORDER BY created_at, action",
        [exportId],
      )
    ).rows as { action: string; actor_user_id: string | null; details: Record<string, unknown> }[];
  const exportRow = async (id: string) =>
    (await q("SELECT * FROM report_exports WHERE id = $1", [id])).rows[0];
  const fileOf = (key: string) => path.join(dir, "files-root", "exports", ...key.split("/"));
  async function settle() {
    await replica(() =>
      q(
        `UPDATE report_exports SET status = 'failed', failure_code = 'internal', completed_at = now(),
                claim_token = NULL, next_attempt_at = NULL
          WHERE organization_id = ANY($1) AND status IN ('queued', 'running')`,
        [[R.id, B.id]],
      ),
    );
  }
  const workerDeps = () => ({
    store: pgStore.createPgExportStore(workerPool),
    storage: files,
    builders: builders.EXPORT_BUILDERS,
    log: silent,
  });
  const schedule = vi.fn();
  const deps = () => ({ workerDeps, schedule });

  beforeAll(async () => {
    releases.push(await acquireExportJobLock());
    releases.push(await acquireExpiryJobLock());
    process.env.DATABASE_URL = TEST_DB.app;
    csv = await import("@/server/exports/csv-reports");
    requests = await import("@/server/exports/requests");
    download = await import("@/server/exports/download");
    reports = await import("@/server/training/reports");
    errors = await import("@/server/errors");
    worker = await import("@/lib/report-exports/worker");
    builders = await import("@/server/exports/builders");
    pgStore = await import("@/lib/report-exports/pg-store");
    const { LocalFileStorage } = await import("@/server/storage/local");
    const { exportFileStorage } = await import("@/server/exports/storage");
    dir = await mkdtemp(path.join(tmpdir(), "ct-csv-"));
    local = new LocalFileStorage({ rootDir: "files-root", secret: "c".repeat(40), cwd: dir });
    files = exportFileStorage(local);

    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    workerPool = new pg.Pool({ connectionString: TEST_DB.app, max: 3 });
    // Only export test files create exports (they all hold the export job lock).
    await q("DELETE FROM report_exports");

    for (const [org, who] of [
      [R, "owner"],
      [B, "ownerB"],
    ] as const) {
      await addPerson(who, null, org);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T125 ${org.slug}`, people[who].id],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, people[who].id],
      );
      people[who].role = "owner";
    }
    await addPerson("admin", "admin", R);
    await addPerson("coord", "coordinator", R);
    await addPerson("coord2", "coordinator", R);
    await addPerson("assessor", "assessor", R);
    await addPerson("l1", "learner", R, INJECTION);
    await addPerson("l2", "learner", R, "Zoë Ünïcode");
    await addPerson("l3", null, R, "Gone Learner");
    await addPerson("gone", null, R, "Gone Reviewer");
    await addPerson("coordB", "coordinator", B);

    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES ($1,$2,'Alpha, "Clinical"','active')`,
      [P1, R.id],
    );
    await replica(async () => {
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'=Cohort+1','2026-01-01','2026-12-31','active')`,
        [K1, R.id, P1],
      );
      for (const [id, who] of [
        [e1, "l1"],
        [e2, "l2"],
        [e3, "l3"],
      ]) {
        await q(
          `INSERT INTO enrollments (id, organization_id, cohort_id, user_id, status, created_at)
           VALUES ($1,$2,$3,$4,'active','2026-02-01T10:00:00Z')`,
          [id, R.id, K1, people[who].id],
        );
      }
      // Bulk learners for paging (users + memberships + enrollments in one statement each).
      await q(
        `INSERT INTO users (id, cognito_sub, email, name)
         SELECT gen_random_uuid(), 't125-${run}-bulk-' || n, 't125-${run}-bulk-' || n || '@example.com',
                'Bulk ' || lpad(n::text, 3, '0')
           FROM generate_series(1, ${BULK}) n`,
      );
      await q(
        `INSERT INTO memberships (organization_id, user_id, role, created_at)
         SELECT $1, u.id, 'learner', now() - interval '3 years' FROM users u
          WHERE u.cognito_sub LIKE 't125-${run}-bulk-%'`,
        [R.id],
      );
      await q(
        `INSERT INTO enrollments (organization_id, cohort_id, user_id, status, created_at)
         SELECT $1, $2, u.id, 'active', '2026-03-01T10:00:00Z' FROM users u
          WHERE u.cognito_sub LIKE 't125-${run}-bulk-%'`,
        [R.id, K1],
      );
      // Stage 12.12: a course requirement (hours requirements are retired); l1 completed it.
      const course = randomUUID();
      await q(
        `INSERT INTO courses (id, organization_id, program_id, name, position, status, is_practical)
         VALUES ($1,$2,$3,'Foundations',0,'active',true)`,
        [course, R.id, P1],
      );
      await q(
        `INSERT INTO credential_requirements (organization_id, program_id, kind, course_id, status)
         VALUES ($1,$2,'course',$3,'active')`,
        [R.id, P1, course],
      );
      await q(
        `INSERT INTO completions (organization_id, enrollment_id, learner_user_id, kind, course_id,
                                  recorded_by_user_id)
         VALUES ($1,$2,$3,'course',$4,$5)`,
        [R.id, e1, people.l1.id, course, people.coord.id],
      );
      const hour = (
        enrollment: string,
        who: string,
        minutes: number,
        status: string,
        reviewer?: string,
      ) =>
        q(
          `INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date,
                                     minutes, description, status, category, reviewed_at,
                                     reviewed_by_user_id, review_note, created_at)
           VALUES ($1,$2,$3,'2026-03-01',$4,'Private activity description',$5::hour_entry_status,
                   'classroom', CASE WHEN $6::uuid IS NULL THEN NULL ELSE '2026-03-05T12:00:00Z'::timestamptz END,
                   $6::uuid, CASE WHEN $5 = 'rejected' THEN 'Private review note' END,
                   '2026-03-02T09:00:00Z')`,
          [R.id, enrollment, people[who].id, minutes, status, reviewer ?? null],
        );
      await hour(e1, "l1", 600, "approved", people.coord.id);
      await hour(e2, "l2", 60, "submitted");
      await hour(e2, "l2", 30, "rejected", people.gone.id);
      await q(
        `INSERT INTO certificates (organization_id, enrollment_id, learner_user_id, program_id,
                                   certificate_number, verification_code, title, issued_at,
                                   expires_at, status, requirements_snapshot)
         VALUES ($1,$2,$3,$4, app.new_certificate_number(now()), app.new_certificate_code(),
                 'Certificate of Clinical Competence', '2026-04-01T10:00:00Z',
                 now() + interval '200 days', 'valid', '{"version":1,"requirements":[]}'::jsonb)`,
        [R.id, e1, people.l1.id, P1],
      );
    });
    certificateCode = (
      await q("SELECT verification_code FROM certificates WHERE enrollment_id = $1", [e1])
    ).rows[0].verification_code;
    const bulk = await q("SELECT id FROM enrollments WHERE organization_id = $1", [R.id]);
    ids.push(...bulk.rows.map((r) => r.id as string));
  }, 120_000);

  afterAll(async () => {
    try {
      await q("DELETE FROM organizations WHERE id = ANY($1)", [[R.id, B.id]]);
      await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t125-${run}-%`]);
      await admin.end();
      await workerPool.end();
      await rm(dir, { recursive: true, force: true });
    } finally {
      for (const release of releases.reverse()) await release();
    }
  });

  beforeEach(() => {
    requests.exportRequestLimiter.reset();
    schedule.mockReset();
  });

  /** Everything a file must never contain. */
  function expectNothingPrivate(text: string) {
    for (const id of ids) expect(text, "an internal id").not.toContain(id);
    expect(text).not.toContain(certificateCode);
    expect(text).not.toMatch(/Private (activity|review|revocation|withdrawal)/);
  }

  // ======================================================================== contents
  describe("contents (same rows as the dashboard)", () => {
    it("learner progress: every row across 3 pages, injection neutralised, BOM, no ids", async () => {
      const file = await csv.buildCsvExport(actor("coord"), "learners", {});
      const rows = parseCsv(file.bytes);
      expect(rows[0]).toEqual(csv.csvHeadings("learners"));
      expect(file.rowCount).toBe(BULK + 3);
      expect(rows).toHaveLength(BULK + 4);
      // The same rows, in the same order, as the dashboard's loader pages.
      const names: (string | null)[] = [];
      for (let page = 1; page <= 3; page++) {
        const p = await reports.getLearnerReport(actor("coord"), {
          ...reports.parseLearnerQuery({}).query,
          page,
          pageSize: 100,
        });
        names.push(...p.items.map((i) => i.learnerName));
      }
      expect(column(rows, "learner_name")).toEqual(
        names.map((n) => (n === null ? "(former member)" : n.startsWith("=") ? `'${n}` : n)),
      );
      expect(column(rows, "learner_name")).toContain(`'${INJECTION}`);
      expect(column(rows, "learner_name")).toContain("Zoë Ünïcode");
      expect(column(rows, "learner_name")).toContain("(former member)");
      expect(column(rows, "cohort_name")[0]).toBe("'=Cohort+1");
      expect(column(rows, "program_name")[0]).toBe('Alpha, "Clinical"');
      const ava = rows.find((r) => r[0] === `'${INJECTION}`)!;
      expect(rows[0].some((h) => h.includes("minutes"))).toBe(false); // no hours columns
      expect(ava[rows[0].indexOf("eligibility_status")]).toBe("eligible");
      expect(ava[rows[0].indexOf("certificate_status")]).toBe("valid");
      expect(ava[rows[0].indexOf("enrolled_on")]).toBe("2026-02-01");
      // Raw bytes: the dangerous cell is quoted AND prefixed.
      const text = new TextDecoder().decode(file.bytes);
      expect(text).toContain(`"'=HYPERLINK(""http://evil.test"",""click"")"`);
      expect(text).not.toMatch(/(^|,)=HYPERLINK/m);
      expectNothingPrivate(text);
    });

    it("cohorts, completion and certificates match the dashboard (no hours CSVs)", async () => {
      const a = actor("coord");
      const completion = parseCsv((await csv.buildCsvExport(a, "completion", {})).bytes);
      const dash = await reports.getCompletionReport(a, {});
      expect(completion).toHaveLength(1 + 1 + dash.programs.length);
      expect(completion[1][0]).toBe(dash.organizationName);
      expect(completion[1][1]).toBe(""); // the summary row
      expect(Number(completion[1][3])).toBe(dash.summary.totalLearners);
      expect(completion[2][1]).toBe('Alpha, "Clinical"');
      expect(completion[1][15]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

      const cohorts = parseCsv((await csv.buildCsvExport(a, "cohorts", {})).bytes);
      const k = (await reports.getCohortReport(a, reports.parseCohortQuery({}).query)).items[0];
      expect(cohorts).toHaveLength(2);
      expect(cohorts[1].slice(0, 6)).toEqual([
        "'=Cohort+1",
        "active",
        "2026-01-01",
        "2026-12-31",
        'Alpha, "Clinical"',
        String(k.totalLearners),
      ]);

      // Stage 12.12: the training-hours CSVs are gone; a request for one is refused.
      expect(csv.CSV_REPORT_TYPES).not.toContain("hours_summary");
      expect(csv.CSV_REPORT_TYPES).not.toContain("hours_entries");

      const certs = parseCsv((await csv.buildCsvExport(a, "certificates", {})).bytes);
      const certDash = (
        await reports.getCertificateReport(a, reports.parseCertificateQuery({}).query)
      ).items[0];
      expect(certs).toHaveLength(2);
      expect(certs[1][0]).toBe(certDash.certificateNumber);
      expect(certs[1][1]).toBe(`'${INJECTION}`);
      expect(certs[1][5]).toBe("2026-04-01");
      expect(certs[1][8]).toBe("valid");

      for (const type of csv.CSV_REPORT_TYPES) {
        expectNothingPrivate(
          new TextDecoder().decode((await csv.buildCsvExport(a, type, {})).bytes),
        );
      }
    });

    it("filters apply exactly as on the dashboard", async () => {
      const a = actor("coord");
      const params = csv.exportParameters("learners", { learner: "zoë" });
      const rows = parseCsv((await csv.buildCsvExport(a, "learners", params)).bytes);
      expect(column(rows, "learner_name")).toEqual(["Zoë Ünïcode"]);
      const eligible = parseCsv(
        (await csv.buildCsvExport(a, "learners", { eligibility: "eligible" })).bytes,
      );
      expect(column(eligible, "learner_name")).toEqual([`'${INJECTION}`]);
    });
  });

  // ======================================================================== permissions
  describe("permissions", () => {
    it("owner, admin and coordinator can build every CSV", async () => {
      for (const who of ["owner", "admin", "coord"]) {
        const f = await csv.buildCsvExport(actor(who), "cohorts", {});
        expect(f.rowCount, who).toBe(1);
      }
    });

    it("assessors and learners: refused before reading; a lied-about role is refused by the database", async () => {
      for (const who of ["assessor", "l2"]) {
        await expect(csv.buildCsvExport(actor(who), "learners", {})).rejects.toMatchObject({
          code: "permission_lost",
        });
        // The application is told "coordinator", the database knows better (42501).
        await expect(
          csv.buildCsvExport(actor(who, "coordinator"), "learners", {}),
        ).rejects.toMatchObject({ cause: expect.objectContaining({ code: "42501" }) });
      }
    });

    it("another organization's coordinator gets nothing of R", async () => {
      await expect(
        csv.buildCsvExport(actor("coordB", "coordinator", R), "learners", {}),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: "42501" }) });
      const own = parseCsv((await csv.buildCsvExport(actor("coordB"), "learners", {})).bytes);
      expect(own).toHaveLength(1); // headings only: B has no enrollments
    });

    it("requests: assessors and learners are refused", async () => {
      for (const who of ["assessor", "l1"]) {
        await expect(
          requests.requestCsvExport(actor(who), "cohorts", {}, deps()),
        ).rejects.toBeInstanceOf(errors.ForbiddenError);
      }
    });
  });

  // ======================================================================== request -> file
  describe("request, file and download", () => {
    it("small export: built during the request, stored, audited (report.exported, mode sync)", async () => {
      const r = await requests.requestCsvExport(actor("coord"), "learners", {}, deps());
      expect(r).toMatchObject({ status: "ready", created: true, mode: "sync" });
      expect(schedule).not.toHaveBeenCalled();
      const stored = await exportRow(r.exportId);
      expect(stored).toMatchObject({
        status: "ready",
        report_type: "learners",
        format: "csv",
        row_count: BULK + 3,
        requested_by_user_id: people.coord.id,
      });
      const bytes = new Uint8Array(await readFile(fileOf(stored.storage_key)));
      expect(bytes.length).toBe(stored.size_bytes);
      expect(parseCsv(bytes)).toHaveLength(BULK + 4);

      const events = await audits(r.exportId);
      expect(events.map((e) => e.action)).toEqual(
        expect.arrayContaining([
          "report.export_requested",
          "report.export_started",
          "report.export_completed",
          "report.exported",
        ]),
      );
      const exported = events.find((e) => e.action === "report.exported")!;
      expect(exported).toMatchObject({
        actor_user_id: people.coord.id,
        details: {
          report: "learners",
          format: "csv",
          mode: "sync",
          rows: BULK + 3,
          bytes: bytes.length,
        },
      });
      const all = JSON.stringify(events);
      expect(all).not.toContain(stored.storage_key.split("/")[1]);
      expect(all).not.toMatch(/HYPERLINK|Zoë|Bulk|Alpha/);
    });

    it("the download returns the stored file to the requester only", async () => {
      const r = await requests.requestCsvExport(actor("coord"), "cohorts", {}, deps());
      expect(r.status).toBe("ready");
      const ok = await download.downloadExport(actor("coord"), r.exportId, local);
      expect(ok.ok).toBe(true);
      if (!ok.ok) return;
      const token = ok.link.url.split("/").pop()!;
      const opened = local.verifyDownloadToken(token);
      expect(opened).toMatchObject({
        ok: true,
        claims: {
          contentType: "text/csv; charset=utf-8",
          disposition: "attachment",
          key: (await exportRow(r.exportId)).storage_key,
          fileName: `credentialtrack-cohorts-${R.slug}-${new Date().toISOString().slice(0, 10)}.csv`,
        },
      });
      expect(ok.link.url).not.toContain((await exportRow(r.exportId)).storage_key);

      // Owners and admins (R2), another coordinator, assessors, learners: refused.
      for (const who of ["owner", "admin", "coord2", "assessor", "l1"]) {
        expect(await download.downloadExport(actor(who), r.exportId, local), who).toEqual({
          ok: false,
          refusal: "not_found",
        });
      }
      // Another organization: nothing.
      expect(await download.downloadExport(actor("coordB"), r.exportId, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      expect(await download.downloadExport(actor("coord"), "not-a-uuid", local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      await expect(
        download.downloadExport(actor("coord"), r.exportId, null),
      ).rejects.toBeInstanceOf(errors.UnavailableError);
      const events = await audits(r.exportId);
      expect(events.filter((e) => e.action === "report.export_download_link_issued")).toHaveLength(
        1,
      );
      expect(events.filter((e) => e.action === "report.export_downloaded")).toHaveLength(0);
      // 5 refusals in R (not_requester) + coordB's "not_found" in ITS organization (Stage 12.9).
      expect(events.filter((e) => e.action === "report.export_download_denied")).toHaveLength(6);
    });

    it("an expired export can no longer be downloaded", async () => {
      const r = await requests.requestCsvExport(actor("admin"), "certificates", {}, deps());
      await replica(() =>
        q(
          `UPDATE report_exports SET started_at = started_at - interval '8 days',
                  completed_at = completed_at - interval '8 days', expires_at = expires_at - interval '8 days'
            WHERE id = $1`,
          [r.exportId],
        ),
      );
      expect(await download.downloadExport(actor("admin"), r.exportId, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
    });

    it("a learner export that evaluates every enrollment runs in the background", async () => {
      const r = await requests.requestCsvExport(
        actor("coord2"),
        "learners",
        { eligibility: "eligible" },
        deps(),
      );
      expect(r).toMatchObject({ status: "queued", created: true, mode: "background" });
      expect(schedule).toHaveBeenCalledWith(r.exportId);
      // The same request again while it is queued: the same export.
      const again = await requests.requestCsvExport(
        actor("coord2"),
        "learners",
        { eligibility: "eligible" },
        deps(),
      );
      expect(again).toMatchObject({ exportId: r.exportId, created: false });
      // The background worker builds it as the requester.
      const summary = await worker.runExportWorker(workerDeps(), { exportId: r.exportId });
      expect(summary).toMatchObject({ ready: 1 });
      const stored = await exportRow(r.exportId);
      expect(stored).toMatchObject({ status: "ready", row_count: 1 });
      const events = await audits(r.exportId);
      expect(events.map((e) => e.action)).not.toContain("report.exported"); // background: export_completed
      expect(events.find((e) => e.action === "report.export_requested")?.details).toEqual({
        report: "learners",
        format: "csv",
        scope: "organization",
        filters: {
          eligibility: "eligible",
          assessmentStatus: "all",
          certificateStatus: "all",
          enrollmentStatus: "all",
          sort: "learner_asc",
        },
      });
    });

    it("free-text filters are stored for the export but never in the audit", async () => {
      const r = await requests.requestCsvExport(
        actor("coord"),
        "learners",
        { learner: "Zoë" },
        deps(),
      );
      const requested = (await audits(r.exportId)).find(
        (e) => e.action === "report.export_requested",
      )!;
      expect(requested.details.filters).toMatchObject({ learnerFilter: true });
      expect(JSON.stringify(requested)).not.toContain("Zoë");
      expect((await exportRow(r.exportId)).row_count).toBe(1);
    });

    it("database limits: a third active export of the same user is refused with a clear message", async () => {
      await settle();
      const bg = (n: number) =>
        requests.requestCsvExport(
          actor("coord2"),
          "learners",
          { eligibility: "eligible", learner: `x${n}` },
          deps(),
        );
      await bg(1);
      await bg(2);
      await expect(bg(3)).rejects.toMatchObject({
        code: "RATE_LIMITED",
        message: expect.stringContaining("2 exports in progress"),
      });
      await settle();
    });

    it("storage off: requests are refused with 503", async () => {
      await expect(
        requests.requestCsvExport(
          actor("coord"),
          "cohorts",
          {},
          { workerDeps: () => null, schedule },
        ),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    });

    it("the requester losing the role before a background build: permission_lost, no file", async () => {
      await settle();
      const r = await requests.requestCsvExport(
        actor("coord2"),
        "learners",
        { eligibility: "requirements_not_met" },
        deps(),
      );
      await replica(() =>
        q("UPDATE memberships SET role = 'assessor' WHERE organization_id = $1 AND user_id = $2", [
          R.id,
          people.coord2.id,
        ]),
      );
      try {
        await worker.runExportWorker(workerDeps(), { exportId: r.exportId });
        expect(await exportRow(r.exportId)).toMatchObject({
          status: "failed",
          failure_code: "permission_lost",
          storage_key: null,
        });
      } finally {
        await replica(() =>
          q(
            "UPDATE memberships SET role = 'coordinator' WHERE organization_id = $1 AND user_id = $2",
            [R.id, people.coord2.id],
          ),
        );
      }
    });
  });
});
