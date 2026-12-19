import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pdfPages, pdfText } from "../pdf-text";
import { TEST_DB, acquireExpiryJobLock, acquireExportJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 12.7: PDF exports end to end on the real database as the application role, with the
 * existing local file storage in a temporary folder:
 *   - migration 0037: the database itself refuses a PDF above 10 MiB (function AND table CHECK),
 *     CSV keeps 25 MiB;
 *   - each of the four PDFs: organization, title, generation date, headings, the dashboard's
 *     values; a multi-page learner report with every row; no ids, codes or private text;
 *   - the existing worker: request (always background) -> claim -> build -> store -> ready;
 *     size failures (too_large, nothing stored, never ready), storage failures (retried);
 *   - permissions: owner / admin / coordinator request and download their OWN PDF; assessors,
 *     learners, other users, another organization and a lied-about role are refused;
 *   - audits never contain report data.
 */
describe.skipIf(!hasTestDatabase)("PDF exports (real database)", () => {
  let pdf: typeof import("@/server/exports/pdf-reports");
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
    name: string;
  }
  const R: Org = {
    id: randomUUID(),
    slug: `t127-${run}-r`,
    name: `T127 Hôpital Saint-Éloi ${run}`,
  };
  const B: Org = { id: randomUUID(), slug: `t127-${run}-b`, name: `T127 Other ${run}` };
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
  const LONG_PROGRAM = `Advanced Clinical Competence Programme for Intensive Care Nursing ${run}`;
  const BULK = 120;
  const MiB = 1024 * 1024;
  const SHA = "a".repeat(64);
  const silent = { info: () => {}, warn: () => {}, error: () => {} };
  const ids: string[] = [R.id, B.id, P1, K1, e1, e2, e3];
  let certificateCode = "";
  let certificateNumber = "";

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
  async function addPerson(who: string, role: Role | null, org: Org, name = `T127 ${who}`) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t127-${run}-${who}`,
      `t127-${run}-${who}@example.com`,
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
  const storedFiles = async () => {
    try {
      return await readdir(path.join(dir, "files-root", "exports", R.id));
    } catch {
      return [];
    }
  };
  /** Ends every active export of the two organizations (the per-user limit is 2). */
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
  const workerDeps = (over: Partial<import("@/lib/report-exports/worker").WorkerDeps> = {}) => ({
    store: pgStore.createPgExportStore(workerPool),
    storage: files,
    builders: builders.EXPORT_BUILDERS,
    log: silent,
    ...over,
  });
  const schedule = vi.fn();
  const deps = () => ({ workerDeps: () => workerDeps(), schedule });
  /** Request a PDF, then let the worker build it (as the background would). */
  async function readyPdf(who: string, type = "cohorts", query: Record<string, unknown> = {}) {
    const r = await requests.requestReportExport(actor(who), type, "pdf", query, deps());
    expect(r).toMatchObject({ status: "queued", mode: "background" });
    expect(schedule).toHaveBeenCalledWith(r.exportId);
    const summary = await worker.runExportWorker(workerDeps(), { exportId: r.exportId });
    expect(summary).toMatchObject({ ready: 1 });
    return r.exportId;
  }
  /** The worker's own functions (app role, no session). */
  const claim = async (id: string) =>
    (
      await workerPool.query(
        "SELECT * FROM app.claim_report_export($1::report_export_type[], $2)",
        [["cohorts", "learners", "certificates"], id],
      )
    ).rows[0] as { export_id: string; claim_token: string };
  const complete = (id: string, token: string, size: number) =>
    workerPool.query("SELECT * FROM app.complete_report_export($1, $2, 1, $3, $4)", [
      id,
      token,
      size,
      SHA,
    ]);

  beforeAll(async () => {
    releases.push(await acquireExportJobLock());
    releases.push(await acquireExpiryJobLock());
    process.env.DATABASE_URL = TEST_DB.app;
    pdf = await import("@/server/exports/pdf-reports");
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
    dir = await mkdtemp(path.join(tmpdir(), "ct-pdf-"));
    local = new LocalFileStorage({ rootDir: "files-root", secret: "p".repeat(40), cwd: dir });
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
        [org.id, org.slug, org.name, people[who].id],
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
    await addPerson("l1", "learner", R, "Zoë Ünïcode");
    await addPerson("l2", "learner", R, "Ава Петрова"); // Cyrillic: not in the standard font
    await addPerson("l3", null, R, "Gone Learner");
    await addPerson("coordB", "coordinator", B);

    await q(`INSERT INTO programs (id, organization_id, name, status) VALUES ($1,$2,$3,'active')`, [
      P1,
      R.id,
      LONG_PROGRAM,
    ]);
    await replica(async () => {
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'Spring 2026','2026-01-01','2026-12-31','active')`,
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
      await q(
        `INSERT INTO users (id, cognito_sub, email, name)
         SELECT gen_random_uuid(), 't127-${run}-bulk-' || n, 't127-${run}-bulk-' || n || '@example.com',
                'Bulk ' || lpad(n::text, 3, '0')
           FROM generate_series(1, ${BULK}) n`,
      );
      await q(
        `INSERT INTO memberships (organization_id, user_id, role, created_at)
         SELECT $1, u.id, 'learner', now() - interval '3 years' FROM users u
          WHERE u.cognito_sub LIKE 't127-${run}-bulk-%'`,
        [R.id],
      );
      await q(
        `INSERT INTO enrollments (organization_id, cohort_id, user_id, status, created_at)
         SELECT $1, $2, u.id, 'active', '2026-03-01T10:00:00Z' FROM users u
          WHERE u.cognito_sub LIKE 't127-${run}-bulk-%'`,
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
      await q(
        `INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date,
                                   minutes, description, status, category, reviewed_at,
                                   reviewed_by_user_id, created_at)
         VALUES ($1,$2,$3,'2026-03-01',630,'Private activity description','approved','classroom',
                 '2026-03-05T12:00:00Z',$4,'2026-03-02T09:00:00Z')`,
        [R.id, e1, people.l1.id, people.coord.id],
      );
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
    const cert = (
      await q(
        "SELECT verification_code, certificate_number FROM certificates WHERE enrollment_id = $1",
        [e1],
      )
    ).rows[0];
    certificateCode = cert.verification_code;
    certificateNumber = cert.certificate_number;
    const bulk = await q("SELECT id FROM enrollments WHERE organization_id = $1", [R.id]);
    ids.push(...bulk.rows.map((r) => r.id as string));
  }, 120_000);

  afterAll(async () => {
    try {
      await q("DELETE FROM organizations WHERE id = ANY($1)", [[R.id, B.id]]);
      await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t127-${run}-%`]);
      await admin.end();
      await workerPool.end();
      await rm(dir, { recursive: true, force: true });
    } finally {
      for (const release of releases.reverse()) await release();
    }
  });

  beforeEach(async () => {
    requests.exportRequestLimiter.reset();
    download.exportDownloadLimiter.reset();
    schedule.mockReset();
    await settle();
  });

  function expectNothingPrivate(text: string) {
    for (const id of ids) expect(text, "an internal id").not.toContain(id);
    expect(text).not.toContain(certificateCode);
    expect(text).not.toMatch(/Private (activity|review|revocation|withdrawal)/);
  }

  // ======================================================================== migration 0037
  describe("migration 0037: the database's size limit per format", () => {
    it("complete_report_export refuses a PDF above 10 MiB (nothing recorded, no key); exactly 10 MiB is fine", async () => {
      const r = await requests.requestReportExport(actor("coord"), "cohorts", "pdf", {}, deps());
      const job = await claim(r.exportId);
      await expect(complete(job.export_id, job.claim_token, 10 * MiB + 1)).rejects.toMatchObject({
        code: "22023",
      });
      expect(await exportRow(r.exportId)).toMatchObject({
        status: "running",
        storage_key: null,
        size_bytes: null,
      });
      const done = (await complete(job.export_id, job.claim_token, 10 * MiB)).rows[0];
      expect(done.status).toBe("ready");
      expect((await exportRow(r.exportId)).size_bytes).toBe(10 * MiB);
    });

    it("CSV keeps 25 MiB; nothing above 25 MiB for any format", async () => {
      const r = await requests.requestReportExport(
        actor("coord"),
        "learners",
        "csv",
        { eligibility: "eligible" }, // always background: stays queued for the worker
        deps(),
      );
      const job = await claim(r.exportId);
      await expect(complete(job.export_id, job.claim_token, 25 * MiB + 1)).rejects.toMatchObject({
        code: "22023",
      });
      expect((await complete(job.export_id, job.claim_token, 10 * MiB + 1)).rows[0].status).toBe(
        "ready",
      );
    });

    it("the table CHECK enforces it for every role (even with triggers off)", async () => {
      const id = await readyPdf("coord");
      await expect(
        replica(() =>
          q("UPDATE report_exports SET size_bytes = $2 WHERE id = $1", [id, 10 * MiB + 1]),
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "report_exports_file" });
      const def = (
        await q(
          "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'report_exports_file'",
        )
      ).rows[0].def as string;
      expect(def).toContain("10485760");
      expect(def).toContain("26214400");
    });

    it("the replaced function keeps its owner, SECURITY DEFINER, search_path and grants", async () => {
      const fn = (
        await q(
          `SELECT r.rolname AS owner, p.prosecdef, p.proconfig,
                  has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app_exec,
                  has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
             FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
            WHERE p.proname = 'complete_report_export'`,
        )
      ).rows;
      expect(fn).toHaveLength(1);
      expect(fn[0]).toMatchObject({
        owner: "credentialtrack_rls",
        prosecdef: true,
        proconfig: ["search_path=pg_catalog"],
        app_exec: true,
        public_exec: false,
      });
    });
  });

  // ======================================================================== contents
  describe("contents (the dashboard's rows, readable tables)", () => {
    it("learner progress: several pages, every learner once, headings and footers on every page", async () => {
      const file = await pdf.buildPdfExport(actor("coord"), "learners", {});
      expect(file.rowCount).toBe(BULK + 3);
      const pages = await pdfPages(file.bytes);
      expect(pages.length).toBeGreaterThanOrEqual(3);
      const today = new Date().toISOString().slice(0, 10);
      expect(pages[0].strings.slice(0, 3)).toEqual([
        "CredentialTrack",
        "Learner progress report",
        R.name,
      ]);
      expect(pages[0].strings[3]).toMatch(new RegExp(`^Generated ${today} \\d{2}:\\d{2} UTC$`));
      // The dashboard's rows, in the dashboard's order.
      const expected: string[] = [];
      for (let page = 1; page <= 2; page++) {
        const p = await reports.getLearnerReport(actor("coord"), {
          ...reports.parseLearnerQuery({}).query,
          page,
          pageSize: 100,
        });
        expected.push(...p.items.map((i) => i.learnerName ?? "Former member"));
      }
      const shown = pages.flatMap((p) =>
        p.strings.filter(
          (s) =>
            /^Bulk \d{3}$/.test(s) || ["Zoë Ünïcode", "Former member", "??? ???????"].includes(s),
        ),
      );
      expect(shown).toEqual(expected.map((n) => (n === "Ава Петрова" ? "??? ???????" : n)));
      pages.forEach((p, i) => {
        // Every heading word, whole (a heading wraps between words, never inside one).
        for (const h of pdf.pdfHeadings("learners")) {
          for (const word of h.split(" ")) {
            expect(
              p.strings.some((s) => s.split(" ").includes(word)),
              `page ${i + 1}: ${h}`,
            ).toBe(true);
          }
        }
        expect(p.strings.at(-1)).toBe(`Page ${i + 1} of ${pages.length}`);
      });
      const text = pages.map((p) => p.text).join("\n");
      expect(text).not.toMatch(/\bhours?\b/i); // Stage 12.12: no training-hours columns
      expect(text).toContain("Eligible");
      expect(text).toContain(certificateNumber);
      expectNothingPrivate(text);
    });

    it("all four reports: title, organization, headings and values; empty filters handled", async () => {
      const a = actor("coord");
      const expect6: Record<string, { title: string; values: string[] }> = {
        completion: {
          title: "Organization completion report",
          values: ["Organization summary", "Programs", "Completion rate"],
        },
        cohorts: { title: "Cohort report", values: ["Spring 2026", "2026-01-01", "Active"] },
        learners: { title: "Learner progress report", values: ["Zoë Ünïcode"] },
        certificates: {
          title: "Certificate report",
          values: [certificateNumber, "Valid", "2026-04-01"],
        },
      };
      for (const type of csv.CSV_REPORT_TYPES) {
        const file = await pdf.buildPdfExport(a, type, {});
        const text = await pdfText(file.bytes);
        expect(text, type).toContain(expect6[type].title);
        expect(text, type).toContain(R.name);
        // A value may wrap inside its cell: its lines are drawn one after the other.
        const flat = text.replace(/\n/g, " ");
        for (const v of expect6[type].values) expect(flat, `${type}: ${v}`).toContain(v);
        if (type !== "completion") {
          for (const h of pdf.pdfHeadings(type)) {
            // Headings may wrap onto two lines; every word is on the page.
            for (const word of h.split(" ")) expect(text, `${type}: ${h}`).toContain(word);
          }
        }
        expectNothingPrivate(text);
      }
      const none = await pdf.buildPdfExport(a, "certificates", { status: "revoked" });
      expect(none.rowCount).toBe(0);
      const noneText = await pdfText(none.bytes);
      expect(noneText).toContain("No rows match the selected filters.");
      expect(noneText).toContain("Filters: Certificate status: Revoked");
    });

    it("a filtered report: the same rows as the dashboard; the search text is never printed", async () => {
      const params = csv.exportParameters("learners", { learner: "zoë", program: P1 });
      const file = await pdf.buildPdfExport(actor("coord"), "learners", params);
      expect(file.rowCount).toBe(1);
      const text = await pdfText(file.bytes);
      expect(text).toContain("Zoë Ünïcode");
      expect(text).not.toContain("Bulk 001");
      expect(text).toContain("Learner: search applied");
      expect(text).toContain("Program: Advanced Clinical");
      expect(text).not.toMatch(/zoë\b/); // lower-case search text
    });
  });

  // ======================================================================== worker + files
  describe("the existing worker builds, stores and completes PDF exports", () => {
    it("request (background) -> claim -> build -> store -> ready; audits without data", async () => {
      const id = await readyPdf("coord", "learners");
      const stored = await exportRow(id);
      expect(stored).toMatchObject({
        status: "ready",
        format: "pdf",
        report_type: "learners",
        row_count: BULK + 3,
        requested_by_user_id: people.coord.id,
      });
      expect(stored.size_bytes).toBeLessThanOrEqual(10 * MiB);
      const bytes = new Uint8Array(await readFile(fileOf(stored.storage_key)));
      expect(bytes.length).toBe(stored.size_bytes);
      expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
      expect((await pdfPages(bytes)).length).toBeGreaterThanOrEqual(3);

      const events = await audits(id);
      expect(events.map((e) => e.action)).toEqual([
        "report.export_requested",
        "report.export_started",
        "report.export_completed",
      ]);
      expect(events.every((e) => e.actor_user_id === people.coord.id)).toBe(true);
      expect(events[2].details).toEqual({
        report: "learners",
        format: "pdf",
        rows: BULK + 3,
        bytes: bytes.length,
      });
      const all = JSON.stringify(events);
      expect(all).not.toContain(stored.storage_key.split("/")[1]);
      expect(all).not.toMatch(/Zoë|Bulk|Advanced Clinical|T127 coord/);
    });

    it("a PDF above 10 MiB from a builder: failed too_large, nothing stored, never ready", async () => {
      const before = await storedFiles();
      const r = await requests.requestReportExport(actor("coord"), "cohorts", "pdf", {}, deps());
      const big = async () => ({
        bytes: new Uint8Array(10 * MiB + 1),
        rowCount: 1,
        contentType: "application/pdf",
      });
      const summary = await worker.runExportWorker(workerDeps({ builders: { cohorts: big } }), {
        exportId: r.exportId,
      });
      expect(summary).toMatchObject({ failed: 1, ready: 0 });
      expect(await exportRow(r.exportId)).toMatchObject({
        status: "failed",
        failure_code: "too_large",
        storage_key: null,
        size_bytes: null,
      });
      expect(await storedFiles()).toEqual(before);
      const failed = (await audits(r.exportId)).find((e) => e.action === "report.export_failed");
      expect(failed?.details).toEqual({ code: "too_large", attempt: 1 });
    });

    it("the real builder stopping at the page limit: too_large, nothing stored", async () => {
      const before = await storedFiles();
      const r = await requests.requestReportExport(actor("coord"), "learners", "pdf", {}, deps());
      const tight = {
        learners: async (job: import("@/lib/report-exports/worker").ClaimedExport) =>
          pdf.buildPdfExport(
            {
              user: { id: job.requestedByUserId },
              org: { id: job.organizationId },
              role: "coordinator",
            },
            "learners",
            job.parameters,
            { limits: { maxBytes: 10 * MiB, maxPages: 1 } },
          ),
      };
      await worker.runExportWorker(workerDeps({ builders: tight }), { exportId: r.exportId });
      expect(await exportRow(r.exportId)).toMatchObject({
        status: "failed",
        failure_code: "too_large",
      });
      expect(await storedFiles()).toEqual(before);
    });

    it("storage unavailable: the existing retry rule (queued again, 1 minute), nothing recorded", async () => {
      const r = await requests.requestReportExport(
        actor("coord"),
        "certificates",
        "pdf",
        {},
        deps(),
      );
      const broken = {
        put: async () => {
          throw new worker.ExportStorageError();
        },
        delete: async () => {},
      };
      const summary = await worker.runExportWorker(workerDeps({ storage: broken }), {
        exportId: r.exportId,
      });
      expect(summary).toMatchObject({ retried: 1, ready: 0 });
      const row = await exportRow(r.exportId);
      expect(row).toMatchObject({ status: "queued", attempts: 1, storage_key: null });
      expect(row.next_attempt_at).not.toBeNull();
    });

    it("CSV exports are unchanged (built during the request, report.exported mode sync)", async () => {
      const r = await requests.requestCsvExport(actor("coord"), "cohorts", {}, deps());
      expect(r).toMatchObject({ status: "ready", mode: "sync" });
      expect((await exportRow(r.exportId)).format).toBe("csv");
      expect((await audits(r.exportId)).map((e) => e.action)).toContain("report.exported");
    });
  });

  // ======================================================================== permissions
  describe("permissions and downloads", () => {
    it("owner, admin and coordinator each request and download their OWN PDF", async () => {
      for (const who of ["owner", "admin", "coord"]) {
        await settle();
        const id = await readyPdf(who, "certificates");
        const ok = await download.downloadExport(actor(who), id, local);
        expect(ok.ok, who).toBe(true);
        if (!ok.ok) continue;
        const token = ok.link.url.split("/").pop()!;
        const stored = await exportRow(id);
        expect(local.verifyDownloadToken(token)).toMatchObject({
          ok: true,
          claims: {
            contentType: "application/pdf",
            disposition: "attachment",
            key: stored.storage_key,
            fileName: `credentialtrack-certificates-${R.slug}-${new Date().toISOString().slice(0, 10)}.pdf`,
          },
        });
        expect(ok.link.url).not.toContain(stored.storage_key);
      }
    });

    it("nobody else downloads it: owner/admin (not requester), another coordinator, assessor, learner, another organization", async () => {
      const id = await readyPdf("coord2", "cohorts");
      for (const who of ["owner", "admin", "coord", "assessor", "l1"]) {
        expect(await download.downloadExport(actor(who), id, local), who).toEqual({
          ok: false,
          refusal: "not_found",
        });
      }
      expect(await download.downloadExport(actor("coordB"), id, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      // Claiming to be in R does not help someone from B.
      expect(await download.downloadExport(actor("coordB", "coordinator", R), id, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
      const events = await audits(id);
      expect(
        events.filter((e) => e.action === "report.export_download_denied").length,
      ).toBeGreaterThanOrEqual(5);
      expect(events.filter((e) => e.action === "report.export_download_link_issued")).toHaveLength(
        0,
      );
      expect(JSON.stringify(events)).not.toMatch(/Spring|T127/);
    });

    it("assessors and learners cannot request; a lied-about role or organization is refused by the database", async () => {
      for (const who of ["assessor", "l1"]) {
        await expect(
          requests.requestReportExport(actor(who), "cohorts", "pdf", {}, deps()),
        ).rejects.toBeInstanceOf(errors.ForbiddenError);
        // The application is told "coordinator"; the database knows better.
        await expect(
          requests.requestReportExport(actor(who, "coordinator"), "cohorts", "pdf", {}, deps()),
        ).rejects.toBeInstanceOf(errors.AppError);
        await expect(
          pdf.buildPdfExport(actor(who, "coordinator"), "cohorts", {}),
        ).rejects.toMatchObject({ cause: expect.objectContaining({ code: "42501" }) });
      }
      // Another organization's coordinator pretending to be in R.
      await expect(
        requests.requestReportExport(
          actor("coordB", "coordinator", R),
          "cohorts",
          "pdf",
          {},
          deps(),
        ),
      ).rejects.toBeInstanceOf(errors.AppError);
      await expect(
        pdf.buildPdfExport(actor("coordB", "coordinator", R), "cohorts", {}),
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: "42501" }) });
      const mine = (
        await q(
          "SELECT count(*)::int AS n FROM report_exports WHERE requested_by_user_id = ANY($1)",
          [[people.assessor.id, people.l1.id, people.coordB.id]],
        )
      ).rows[0].n;
      expect(mine).toBe(0);
    });

    it("the requester losing the role before the build: permission_lost, no file", async () => {
      const before = await storedFiles();
      const r = await requests.requestReportExport(actor("coord2"), "cohorts", "pdf", {}, deps());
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
        expect(await storedFiles()).toEqual(before);
      } finally {
        await replica(() =>
          q(
            "UPDATE memberships SET role = 'coordinator' WHERE organization_id = $1 AND user_id = $2",
            [R.id, people.coord2.id],
          ),
        );
      }
    });

    it("the database's active-export limit applies to PDFs too (2 per user)", async () => {
      await requests.requestReportExport(actor("admin"), "cohorts", "pdf", {}, deps());
      await requests.requestReportExport(actor("admin"), "learners", "pdf", {}, deps());
      await expect(
        requests.requestReportExport(actor("admin"), "certificates", "pdf", {}, deps()),
      ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    });
  });
});
