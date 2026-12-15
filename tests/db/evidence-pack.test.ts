import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pdfText } from "../pdf-text";
import { readZip, type ZipEntry } from "../zip-entries";
import { TEST_DB, acquireExpiryJobLock, acquireExportJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 12.8: evidence packs end to end on the real database as the application role, with the
 * existing local file storage in a temporary folder:
 *   - the archive: fixed entry names, valid ZIP (central directory + CRC-32 checked), the
 *     manifest's size and SHA-256 of every other entry, nothing private in any file;
 *   - contents (Stage 12.12: no training-hours file any more): every marked trainer assessment
 *     (no answers or feedback), every completion (revoked marked, no note), the summary PDF;
 *   - certificates: none, valid (first download generated through the shared path), expired
 *     (included, state expired), revoked (never included), stored PDF missing or different
 *     (left out, manifest included: false); migration 0038;
 *   - isolation: staff of the organization, the learner's OWN enrollment only; other learners,
 *     other organizations, assessors, a lied-about role and forged jobs are refused; the worker
 *     checks again (permission_lost); downloads are the requester's only;
 *   - the worker: registered, claimed, ready, storage failure retried (partial file removed),
 *     oversized ZIP refused (nothing stored, never ready); CSV and PDF exports unaffected;
 *   - audit: report.export_completed and report.evidence_pack_generated with safe details only.
 */
describe.skipIf(!hasTestDatabase)("evidence packs (real database)", () => {
  let requests: typeof import("@/server/exports/requests");
  let download: typeof import("@/server/exports/download");
  let evidence: typeof import("@/server/exports/evidence-pack");
  let errors: typeof import("@/server/errors");
  let worker: typeof import("@/lib/report-exports/worker");
  let builders: typeof import("@/server/exports/builders");
  let pgStore: typeof import("@/lib/report-exports/pg-store");
  let certDocs: typeof import("@/server/training/certificate-documents");
  let admin: pg.Client;
  let workerPool: pg.Pool;
  let releaseLock: (() => Promise<void>) | undefined;
  let releaseExpiryJobLock: (() => Promise<void>) | undefined;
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
  const R: Org = { id: randomUUID(), slug: `t128-${run}-r`, name: `T128 Clinique ${run}` };
  const B: Org = { id: randomUUID(), slug: `t128-${run}-b`, name: `T128 Other ${run}` };
  const people: Record<string, { id: string; org: Org; role: Role | null }> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const actor = (who: string, role?: Role, org?: Org) => ({
    user: { id: people[who].id },
    org: { id: (org ?? people[who].org).id, slug: (org ?? people[who].org).slug },
    role: (role ?? people[who].role) as Role,
  });
  const P1 = randomUUID();
  const K1 = randomUUID();
  const C1 = randomUUID();
  const M1 = randomUUID();
  const PB = randomUUID();
  const KB = randomUUID();
  // e1 valid certificate (+ all content), e2 none, e3 expired, e4 revoked, e5 stored PDF
  // missing, e6 stored PDF different, eB another organization.
  const [e1, e2, e3, e4, e5, e6, eB] = Array.from({ length: 7 }, () => randomUUID());
  const silent = { info: () => {}, warn: () => {}, error: () => {} };
  const ids: string[] = [R.id, B.id, P1, K1, C1, M1, PB, KB, e1, e2, e3, e4, e5, e6, eB];
  const certs: Record<string, { id: string; number: string; code: string }> = {};
  const EXPECTED = [
    "evidence-pack/learner-summary.pdf",
    "evidence-pack/assessment-attempts.csv",
    "evidence-pack/course-completions.csv",
  ];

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
  async function addPerson(who: string, role: Role | null, org: Org, name = `T128 ${who}`) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t128-${run}-${who}`,
      `t128-${run}-${who}@example.com`,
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
  async function hour(
    enrollment: string,
    who: string,
    status: string,
    minutes: number,
    description: string,
    o: { reviewed?: boolean; withdrawn?: boolean; revoked?: boolean } = {},
  ) {
    const id = randomUUID();
    ids.push(id);
    await q(
      `INSERT INTO hour_entries (id, organization_id, enrollment_id, learner_user_id, activity_date,
                                 minutes, description, status, category, reviewed_at,
                                 reviewed_by_user_id, review_note, withdrawn_at, revoked_at,
                                 revoked_by_user_id, revocation_reason, created_at)
       VALUES ($1,$2,$3,$4,'2026-03-01',$5,$6,$7::hour_entry_status,'classroom',
               CASE WHEN $8 THEN '2026-03-05T12:00:00Z'::timestamptz END,
               CASE WHEN $8 THEN $9::uuid END,
               CASE WHEN $7 = 'rejected' THEN 'Private review note' END,
               CASE WHEN $10 THEN '2026-03-04T12:00:00Z'::timestamptz END,
               CASE WHEN $11 THEN '2026-03-06T12:00:00Z'::timestamptz END,
               CASE WHEN $11 THEN $9::uuid END,
               CASE WHEN $11 THEN 'Private revocation reason' END,
               '2026-03-02T09:00:00Z')`,
      [
        id,
        people[who].org.id,
        enrollment,
        people[who].id,
        minutes,
        description,
        status,
        o.reviewed ?? false,
        people.coord.id,
        o.withdrawn ?? false,
        o.revoked ?? false,
      ],
    );
  }
  async function certificate(
    key: string,
    org: Org,
    enrollment: string,
    who: string,
    program: string,
    expires: string | null,
    revoked = false,
  ) {
    const id = randomUUID();
    await q(
      `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                 certificate_number, verification_code, title, issued_at,
                                 expires_at, status, requirements_snapshot, revoked_at,
                                 revocation_reason)
       VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
               'Certificate of Clinical Competence', '2026-04-01T10:00:00Z',
               CASE WHEN $6::text IS NULL THEN NULL ELSE now() + $6::interval END,
               $7::text::certificate_status, '{"version":1,"requirements":[]}'::jsonb,
               CASE WHEN $7::text = 'revoked' THEN now() END,
               CASE WHEN $7::text = 'revoked' THEN 'Private certificate revocation reason' END)`,
      [id, org.id, enrollment, people[who].id, program, expires, revoked ? "revoked" : "valid"],
    );
    const row = (
      await q("SELECT certificate_number, verification_code FROM certificates WHERE id = $1", [id])
    ).rows[0];
    certs[key] = { id, number: row.certificate_number, code: row.verification_code };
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
  /** Certificate PDFs live in "files"; export files in "exports" (Stage 12.10). */
  const fileOf = (key: string) => path.join(dir, "files-root", "files", ...key.split("/"));
  const exportFileOf = (key: string) => path.join(dir, "files-root", "exports", ...key.split("/"));
  /** Everything stored for the organization, in both areas. */
  const storedNames = async () => {
    const names: string[] = [];
    for (const area of ["files", "exports"]) {
      try {
        for (const n of await readdir(path.join(dir, "files-root", area, R.id))) {
          names.push(`${area}/${n}`);
        }
      } catch {
        // nothing stored in this area
      }
    }
    return names.sort();
  };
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
  const evidenceBuilder = () => builders.evidencePackBuilder(() => local);
  const workerDeps = (over: Partial<import("@/lib/report-exports/worker").WorkerDeps> = {}) => ({
    store: pgStore.createPgExportStore(workerPool),
    storage: files,
    builders: { ...builders.EXPORT_BUILDERS, evidence_pack: evidenceBuilder() },
    log: silent,
    onReady: evidence.auditEvidencePackReady,
    ...over,
  });
  const schedule = vi.fn();
  const deps = () => ({ workerDeps: () => workerDeps(), schedule });
  /** Request a pack as `who`, let the worker build it, and return the archive's entries. */
  async function readyPack(who: string, enrollment: string, role?: Role) {
    const r = await requests.requestEvidencePack(actor(who, role), enrollment, deps());
    expect(r).toMatchObject({ status: "queued", mode: "background", created: true });
    expect(schedule).toHaveBeenCalledWith(r.exportId);
    const summary = await worker.runExportWorker(workerDeps(), { exportId: r.exportId });
    expect(summary).toMatchObject({ ready: 1 });
    const row = await exportRow(r.exportId);
    expect(row).toMatchObject({ status: "ready", format: "zip", report_type: "evidence_pack" });
    const bytes = new Uint8Array(await readFile(exportFileOf(row.storage_key)));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(row.sha256);
    expect(bytes.length).toBe(row.size_bytes);
    return { exportId: r.exportId as string, row, bytes, entries: readZip(bytes) };
  }
  const BOM = String.fromCharCode(0xfeff);
  const entry = (entries: ZipEntry[], name: string) => {
    const e = entries.find((x) => x.name === `evidence-pack/${name}`);
    if (!e) throw new Error(`${name} missing`);
    return e;
  };
  const text = (e: ZipEntry) => new TextDecoder().decode(e.bytes);
  const manifestOf = (entries: ZipEntry[]) => JSON.parse(text(entry(entries, "manifest.json")));
  const csvRows = (e: ZipEntry) =>
    text(e)
      .replace(BOM, "")
      .split("\r\n")
      .filter((l) => l.length > 0);
  function expectNothingPrivate(content: string) {
    for (const id of ids) expect(content, "an internal id").not.toContain(id);
    for (const c of Object.values(certs)) expect(content).not.toContain(c.code);
    expect(content).not.toMatch(/Private (review|revocation|void|assessor|completion|certificate)/);
    expect(content).not.toContain("@example.com");
    expect(content).not.toContain("files-root");
  }
  /** Every entry except the certificate document itself (it prints its verification link). */
  async function packText(entries: ZipEntry[]) {
    const parts: string[] = [];
    for (const e of entries) {
      if (e.name.endsWith("certificate.pdf")) continue;
      parts.push(e.name.endsWith(".pdf") ? await pdfText(e.bytes) : text(e));
    }
    return parts.join("\n");
  }
  async function withApp<T>(who: string, org: Org, fn: (c: pg.PoolClient) => Promise<T>) {
    const client = await workerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [people[who].id, org.id],
      );
      return await fn(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }
  // Two locks, always in this order: export jobs first, then the expiry job. No file that holds the
  // expiry-job lock ever waits for the export lock, so the two cannot block each other in a circle.
  beforeAll(async () => {
    releaseLock = await acquireExportJobLock();
  }, 120_000);
  // This file commits certificates that the global expiry job (run by other test files) picks up.
  // Without this lock the job and the clean-up below can deadlock: see certificate-documents.test.ts.
  // Its own step: it only waits its turn. Held until the clean-up is done.
  beforeAll(async () => {
    releaseExpiryJobLock = await acquireExpiryJobLock();
  }, 120_000);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    requests = await import("@/server/exports/requests");
    download = await import("@/server/exports/download");
    evidence = await import("@/server/exports/evidence-pack");
    errors = await import("@/server/errors");
    worker = await import("@/lib/report-exports/worker");
    builders = await import("@/server/exports/builders");
    pgStore = await import("@/lib/report-exports/pg-store");
    certDocs = await import("@/server/training/certificate-documents");
    const asr = await import("@/server/training/assessment-requests");
    const comp = await import("@/server/training/completions");
    const { LocalFileStorage } = await import("@/server/storage/local");
    const { exportFileStorage } = await import("@/server/exports/storage");
    dir = await mkdtemp(path.join(tmpdir(), "ct-evidence-"));
    local = new LocalFileStorage({ rootDir: "files-root", secret: "e".repeat(40), cwd: dir });
    files = exportFileStorage(local);

    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    workerPool = new pg.Pool({ connectionString: TEST_DB.app, max: 3 });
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
    await addPerson("l1", "learner", R, "Zoë Learner");
    for (const who of ["l2", "l3", "l4", "l5", "l6"]) await addPerson(who, "learner", R);
    await addPerson("coordB", "coordinator", B);
    await addPerson("lB", "learner", B);
    await q(
      `INSERT INTO programs (id, organization_id, name, status, certificate_title)
       VALUES ($1,$2,'Critical Care Programme','active','Certificate of Clinical Competence'),
              ($3,$4,'Other Programme','active','Certificate')`,
      [P1, R.id, PB, B.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position, status, is_practical)
       VALUES ($1,$2,$3,'Clinical foundations',0,'active',true)`,
      [C1, R.id, P1],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position, status)
       VALUES ($1,$2,$3,'Infection control',0,'active')`,
      [M1, R.id, C1],
    );
    await replica(async () => {
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'Spring 2026','2026-01-01','2026-12-31','active'),
                ($4,$5,$6,'Other cohort','2026-01-01','2026-12-31','active')`,
        [K1, R.id, P1, KB, B.id, PB],
      );
      for (const [id, who, org, cohort] of [
        [e1, "l1", R, K1],
        [e2, "l2", R, K1],
        [e3, "l3", R, K1],
        [e4, "l4", R, K1],
        [e5, "l5", R, K1],
        [e6, "l6", R, K1],
        [eB, "lB", B, KB],
      ] as const) {
        await q(
          `INSERT INTO enrollments (id, organization_id, cohort_id, user_id, status, created_at)
           VALUES ($1,$2,$3,$4,'active','2026-02-01T10:00:00Z')`,
          [id, org.id, cohort, people[who].id],
        );
      }
      // Stage 12.12: no hours requirement (retired) - the course and the module.
      await q(
        `INSERT INTO credential_requirements (organization_id, program_id, kind, course_id, status)
         VALUES ($1,$2,'course',$3,'active')`,
        [R.id, P1, C1],
      );
      await q(
        `INSERT INTO credential_requirements (organization_id, program_id, kind, course_id,
                                              module_id, status)
         VALUES ($1,$2,'module',$3,$4,'active')`,
        [R.id, P1, C1, M1],
      );
      await hour(e1, "l1", "approved", 630, '=Ward rounds, "night" shift', { reviewed: true });
      await hour(e1, "l1", "approved", 45, "Simulation lab", { reviewed: true });
      await hour(e1, "l1", "submitted", 60, "Pending entry text");
      await hour(e1, "l1", "rejected", 30, "Rejected entry text", { reviewed: true });
      await hour(e1, "l1", "withdrawn", 20, "Withdrawn entry text", { withdrawn: true });
      await hour(e1, "l1", "revoked", 90, "Revoked entry text", { reviewed: true, revoked: true });
      await hour(e2, "l2", "approved", 15, "Other learner entry", { reviewed: true });
      await hour(eB, "lB", "approved", 700, "Other organization entry", { reviewed: true });

      await certificate("c1", R, e1, "l1", P1, "200 days");
      await certificate("c3", R, e3, "l3", P1, "-5 days");
      await certificate("c4", R, e4, "l4", P1, null, true);
      await certificate("c5", R, e5, "l5", P1, null);
      await certificate("c6", R, e6, "l6", P1, null);
      await certificate("cB", B, eB, "lB", PB, null);
    });
    // Completions and trainer assessments through the real services. A learner can only ask
    // for an assessment once the required course and module are completed, so the completions
    // come first (e1's module completion is revoked afterwards).
    const c = await comp.recordCompletion(actor("coord"), e1, {
      kind: "module",
      moduleId: M1,
      note: "Private completion note",
    });
    const c2 = await comp.recordCompletion(actor("coord"), e1, { kind: "course", courseId: C1 });
    ids.push(c.id, c2.id);
    const e2Done = [
      await comp.recordCompletion(actor("coord"), e2, { kind: "module", moduleId: M1 }),
      await comp.recordCompletion(actor("coord"), e2, { kind: "course", courseId: C1 }),
    ];
    const assess = async (enrollmentId: string, learner: string, marks: number) => {
      const { id: requestId } = await asr.requestAssessment(actor(learner), enrollmentId);
      await asr.sendQuestions(actor("coord"), requestId, {
        questions: [{ question: "Describe the hand hygiene steps.", marks: 10 }],
        passMarks: 7,
      });
      const question = (
        await q("SELECT id FROM assessment_request_questions WHERE request_id = $1", [requestId])
      ).rows[0].id as string;
      await asr.submitAnswers(actor(learner), requestId, [
        { id: question, answer: "Private review answer" },
      ]);
      await asr.markAnswers(actor("coord"), requestId, {
        marks: [{ id: question, marks }],
        feedback: "Private assessor feedback",
      });
    };
    await assess(e1, "l1", 4);
    await assess(e1, "l1", 9);
    await assess(e2, "l2", 2);
    await comp.revokeCompletion(actor("coord"), c.id);
    for (const done of e2Done) await comp.revokeCompletion(actor("coord"), done.id);
  }, 120_000);
  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[R.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t128-${run}-%`]);
    await admin.end();
    await workerPool.end();
    await rm(dir, { recursive: true, force: true });
    await releaseExpiryJobLock?.(); // reverse order
    await releaseLock?.();
  });

  beforeEach(async () => {
    requests.exportRequestLimiter.reset();
    download.exportDownloadLimiter.reset();
    schedule.mockReset();
    await settle();
  });

  // ============================================================================ migration 0038
  describe("migration 0038: app.certificate_document_file", () => {
    it("returns the recorded key, hash and size only to an allowed downloader", async () => {
      const read = (who: string, certificate: string, org = R) =>
        withApp(who, org, (c) =>
          c.query("SELECT * FROM app.certificate_document_file($1, $2)", [org.id, certificate]),
        );
      // No document yet: no rows.
      expect((await read("coord", certs.c6.id)).rows).toEqual([]);
      const link = await certDocs.downloadCertificate(actor("coord"), certs.c6.id, local);
      expect(link.ok).toBe(true);
      const recorded = (
        await q(
          "SELECT storage_key, sha256, size_bytes FROM certificate_documents WHERE certificate_id = $1",
          [certs.c6.id],
        )
      ).rows[0];
      expect((await read("coord", certs.c6.id)).rows).toEqual([recorded]);
      expect((await read("l6", certs.c6.id)).rows).toEqual([recorded]);
      // Another learner, an assessor, another organization: nothing.
      expect((await read("l1", certs.c6.id)).rows).toEqual([]);
      expect((await read("assessor", certs.c6.id)).rows).toEqual([]);
      expect((await read("coordB", certs.c6.id, B)).rows).toEqual([]);
      // Never the verification code; the table itself stays unreadable for the app role.
      expect(Object.keys((await read("coord", certs.c6.id)).rows[0])).toEqual([
        "storage_key",
        "sha256",
        "size_bytes",
      ]);
      await expect(
        withApp("coord", R, (cl) => cl.query("SELECT * FROM certificate_documents")),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });
  // ============================================================================== the archive
  describe("a staff pack (coordinator, valid certificate never downloaded before)", () => {
    let pack: Awaited<ReturnType<typeof readyPack>>;
    beforeAll(async () => {
      requests.exportRequestLimiter.reset();
      await settle();
      expect(
        (await q("SELECT 1 FROM certificate_documents WHERE certificate_id = $1", [certs.c1.id]))
          .rowCount,
      ).toBe(0);
      pack = await readyPack("coord", e1);
    });

    it("has exactly the fixed entries, in order, as a valid ZIP", () => {
      expect(pack.entries.map((e) => e.name)).toEqual([
        ...EXPECTED,
        "evidence-pack/certificate.pdf",
        "evidence-pack/manifest.json",
      ]);
      for (const e of pack.entries) {
        expect(e.name).toMatch(/^evidence-pack\/[a-z0-9-]+\.(pdf|csv|json)$/);
      }
      expect(pack.row.row_count).toBe(2 + 2); // attempts + completions
    });

    it("the manifest describes every other entry with its exact size and SHA-256", () => {
      const m = manifestOf(pack.entries);
      expect(m).toMatchObject({
        format: "credentialtrack-evidence-pack",
        version: 1,
        organization: { name: R.name },
        learner: { name: "Zoë Learner" },
        program: { name: "Critical Care Programme" },
        cohort: { name: "Spring 2026" },
        enrollment: { status: "active" },
        certificate: { included: true, number: certs.c1.number, state: "valid" },
        hash: { algorithm: "sha256" },
      });
      expect(new Date(m.generatedAt).toISOString()).toBe(m.generatedAt);
      expect(m.files.map((f: { name: string }) => f.name)).toEqual(
        pack.entries.map((e) => e.name).filter((n) => !n.endsWith("manifest.json")),
      );
      for (const f of m.files) {
        const e = entry(pack.entries, f.name.replace("evidence-pack/", ""));
        expect(f.bytes).toBe(e.bytes.length);
        expect(f.sha256).toBe(createHash("sha256").update(e.bytes).digest("hex"));
        expect(f.format).toBe(f.name.split(".").pop());
      }
      expect(Object.keys(m.certificate).sort()).toEqual(["included", "number", "state"]);
    });

    it("no training-hours file; CSV rules kept (BOM, CRLF)", async () => {
      expect(pack.entries.some((e) => /hours/.test(e.name))).toBe(false);
      const e = entry(pack.entries, "assessment-attempts.csv");
      expect([...e.bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(text(e)).toContain("\r\n");
      // Old hour entries (still kept in the database) never appear in any file.
      const all = await packText(pack.entries);
      for (const hidden of ["Ward rounds", "Simulation lab", "Approved hours"]) {
        expect(all).not.toContain(hidden);
      }
    });

    it("every marked trainer assessment, without the answers or the feedback", () => {
      const rows = csvRows(entry(pack.entries, "assessment-attempts.csv"));
      expect(rows[0]).toBe(
        "Assessment,Attempt number,Date,Score,Maximum score,Percentage,Result,Status",
      );
      const body = rows.slice(1).map((r) => {
        const cells = r.split(",");
        return [...cells.slice(0, 2), ...cells.slice(3)];
      });
      expect(body).toEqual([
        ["Trainer assessment", "1", "4", "10", "40", "fail", "recorded"],
        ["Trainer assessment", "2", "9", "10", "90", "pass", "recorded"],
      ]);
    });

    it("every completion; the revoked one marked revoked, without the note", () => {
      const rows = csvRows(entry(pack.entries, "course-completions.csv"));
      expect(rows[0]).toBe("Item,Type,Status,Recorded on,Revoked on");
      const body = rows.slice(1).map((r) => r.split(",").slice(0, 3));
      expect(body).toEqual(
        expect.arrayContaining([
          ["Module: Infection control", "module", "revoked"],
          ["Course: Clinical foundations", "course", "active"],
        ]),
      );
      expect(body).toHaveLength(2);
    });
    it("the summary PDF: learner, organization, program, cohort, figures and certificate", async () => {
      const t = await pdfText(entry(pack.entries, "learner-summary.pdf").bytes);
      for (const s of [
        "Learner evidence summary",
        R.name,
        "Zoë Learner",
        "Critical Care Programme",
        "Spring 2026",
        "Eligibility",
        "Trainer assessment",
        certs.c1.number,
        "Yes (certificate.pdf)",
        "Page 1 of",
      ]) {
        expect(t).toContain(s);
      }
    });

    it("the certificate is the stored first-download document (generated once, audited)", async () => {
      const doc = (
        await q(
          "SELECT sha256, size_bytes, created_by_user_id FROM certificate_documents WHERE certificate_id = $1",
          [certs.c1.id],
        )
      ).rows[0];
      const pdf = entry(pack.entries, "certificate.pdf").bytes;
      expect(createHash("sha256").update(pdf).digest("hex")).toBe(doc.sha256);
      expect(pdf.length).toBe(doc.size_bytes);
      expect(doc.created_by_user_id).toBe(people.coord.id);
      const created = await q(
        "SELECT count(*)::int AS n FROM audit_events WHERE action = 'certificate.document_created' AND target_id = $1",
        [certs.c1.id],
      );
      expect(created.rows[0].n).toBe(1);
      // A later download reuses it - never regenerated.
      const again = await certDocs.downloadCertificate(actor("coord"), certs.c1.id, local);
      expect(again.ok).toBe(true);
      const after = await q("SELECT sha256 FROM certificate_documents WHERE certificate_id = $1", [
        certs.c1.id,
      ]);
      expect(after.rows[0].sha256).toBe(doc.sha256);
    });

    it("nothing private in any file (ids, emails, codes, notes, reasons, keys)", async () => {
      const all = await packText(pack.entries);
      expectNothingPrivate(all);
      expect(all).not.toContain(pack.row.storage_key);
    });

    it("audits report.export_completed and report.evidence_pack_generated with safe details", async () => {
      const events = await audits(pack.exportId);
      const generated = events.find((e) => e.action === "report.evidence_pack_generated");
      expect(events.map((e) => e.action)).toEqual(
        expect.arrayContaining(["report.export_completed", "report.evidence_pack_generated"]),
      );
      expect(generated).toMatchObject({ actor_user_id: people.coord.id });
      expect(generated?.details).toEqual({
        report: "evidence_pack",
        format: "zip",
        scope: "organization",
        exportId: pack.exportId,
        enrollmentId: e1,
        bytes: pack.bytes.length,
        files: 5,
        attempts: 2,
        completions: 2,
        certificateIncluded: true,
        learnerSelf: false,
      });
      const all = JSON.stringify(events);
      expect(all).not.toContain(pack.row.storage_key);
      expect(all).not.toContain(pack.row.sha256);
      expect(all).not.toContain("Zoë");
      expect(all).not.toContain("@example.com");
      expect(all).not.toContain(certs.c1.code);
    });

    it("downloads as credentialtrack-evidence-pack-<org>-<date>.zip, requester only", async () => {
      const result = await download.downloadExport(actor("coord"), pack.exportId, local);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const token = result.link.url.split("/").pop() ?? "";
      const day = new Date(pack.row.completed_at).toISOString().slice(0, 10);
      expect(local.verifyDownloadToken(token)).toMatchObject({
        ok: true,
        claims: {
          contentType: "application/zip",
          fileName: `credentialtrack-evidence-pack-${R.slug}-${day}.zip`,
        },
      });
      for (const who of ["coord2", "admin", "owner", "l1"]) {
        expect(await download.downloadExport(actor(who), pack.exportId, local)).toEqual({
          ok: false,
          refusal: "not_found",
        });
      }
      expect(
        await download.downloadExport(actor("coordB", undefined, B), pack.exportId, local),
      ).toEqual({ ok: false, refusal: "not_found" });
    });
  });
  describe("the learner's own pack", () => {
    it("is built from the learner's own data (learnerSelf), same content rules", async () => {
      const pack = await readyPack("l1", e1);
      expect(pack.entries.map((e) => e.name)).toEqual([
        ...EXPECTED,
        "evidence-pack/certificate.pdf",
        "evidence-pack/manifest.json",
      ]);
      const m = manifestOf(pack.entries);
      expect(m.learner).toEqual({ name: "Zoë Learner" });
      expect(m.certificate).toEqual({ included: true, number: certs.c1.number, state: "valid" });
      expect(csvRows(entry(pack.entries, "assessment-attempts.csv"))).toHaveLength(3);
      expect(csvRows(entry(pack.entries, "course-completions.csv"))).toHaveLength(3);
      expectNothingPrivate(await packText(pack.entries));
      const generated = (await audits(pack.exportId)).find(
        (e) => e.action === "report.evidence_pack_generated",
      );
      expect(generated?.details).toMatchObject({ scope: "own", learnerSelf: true });
      expect(await download.downloadExport(actor("l1"), pack.exportId, local)).toMatchObject({
        ok: true,
      });
      expect(await download.downloadExport(actor("coord"), pack.exportId, local)).toEqual({
        ok: false,
        refusal: "not_found",
      });
    });
  });

  // ============================================================================ certificates
  describe("certificate cases", () => {
    it("no certificate: not included, state none", async () => {
      const pack = await readyPack("coord", e2);
      expect(pack.entries.map((e) => e.name)).toEqual([...EXPECTED, "evidence-pack/manifest.json"]);
      expect(manifestOf(pack.entries).certificate).toEqual({
        included: false,
        number: null,
        state: "none",
      });
    });

    it("expired: included, with its actual state (staff and the learner)", async () => {
      for (const who of ["coord", "l3"]) {
        await settle();
        const pack = await readyPack(who, e3);
        expect(manifestOf(pack.entries).certificate).toEqual({
          included: true,
          number: certs.c3.number,
          state: "expired",
        });
        expect(pack.entries.some((e) => e.name === "evidence-pack/certificate.pdf")).toBe(true);
        expect(await pdfText(entry(pack.entries, "learner-summary.pdf").bytes)).toContain(
          "Expired",
        );
      }
    });

    it("revoked: never included (no document generated)", async () => {
      const pack = await readyPack("coord", e4);
      expect(pack.entries.map((e) => e.name)).toEqual([...EXPECTED, "evidence-pack/manifest.json"]);
      expect(manifestOf(pack.entries).certificate).toEqual({
        included: false,
        number: certs.c4.number,
        state: "revoked",
      });
      expect(
        (await q("SELECT 1 FROM certificate_documents WHERE certificate_id = $1", [certs.c4.id]))
          .rowCount,
      ).toBe(0);
      expectNothingPrivate(await packText(pack.entries));
    });

    it("stored PDF missing: left out, pack still created, included false", async () => {
      expect((await certDocs.downloadCertificate(actor("coord"), certs.c5.id, local)).ok).toBe(
        true,
      );
      const key = (
        await q("SELECT storage_key FROM certificate_documents WHERE certificate_id = $1", [
          certs.c5.id,
        ])
      ).rows[0].storage_key;
      await local.delete("files", key);
      const pack = await readyPack("coord", e5);
      expect(pack.entries.map((e) => e.name)).toEqual([...EXPECTED, "evidence-pack/manifest.json"]);
      expect(manifestOf(pack.entries).certificate).toEqual({
        included: false,
        number: certs.c5.number,
        state: "valid",
      });
      expect(await pdfText(entry(pack.entries, "learner-summary.pdf").bytes)).toMatch(
        /Included in this pack\s*No/,
      );
    });

    it("stored PDF different from the recorded SHA-256: never included", async () => {
      // c6's document is created by the migration 0038 test (or here).
      await certDocs.downloadCertificate(actor("coord"), certs.c6.id, local);
      const doc = (
        await q(
          "SELECT storage_key, size_bytes FROM certificate_documents WHERE certificate_id = $1",
          [certs.c6.id],
        )
      ).rows[0];
      // Same size, different bytes.
      await writeFile(fileOf(doc.storage_key), Buffer.alloc(doc.size_bytes, 0x41));
      const pack = await readyPack("l6", e6);
      expect(pack.entries.some((e) => e.name.endsWith("certificate.pdf"))).toBe(false);
      expect(manifestOf(pack.entries).certificate).toMatchObject({
        included: false,
        state: "valid",
      });
    });
  });
  // =============================================================================== isolation
  describe("isolation", () => {
    const refused = async (p: Promise<unknown>) => {
      const e = await p.then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(errors.AppError);
      return e as InstanceType<typeof errors.AppError>;
    };
    const active = async () =>
      (
        await q(
          "SELECT count(*)::int AS n FROM report_exports WHERE organization_id = ANY($1) AND status IN ('queued','running')",
          [[R.id, B.id]],
        )
      ).rows[0].n;

    it("a learner cannot request another learner's or another organization's enrollment", async () => {
      for (const enrollment of [e2, eB, randomUUID()]) {
        expect(
          await refused(requests.requestEvidencePack(actor("l1"), enrollment, deps())),
        ).toBeInstanceOf(errors.NotFoundError);
      }
      expect(
        await refused(requests.requestEvidencePack(actor("l1"), "not-a-uuid", deps())),
      ).toBeInstanceOf(errors.NotFoundError);
      expect(await active()).toBe(0);
    });

    it("staff of another organization, a forged organization and assessors are refused", async () => {
      expect(
        await refused(requests.requestEvidencePack(actor("coordB", undefined, B), e1, deps())),
      ).toBeInstanceOf(errors.NotFoundError);
      // The R coordinator's session pointed at organization B: not a member there.
      await refused(requests.requestEvidencePack(actor("coord", "coordinator", B), e1, deps()));
      expect(
        await refused(requests.requestEvidencePack(actor("assessor"), e1, deps())),
      ).toBeInstanceOf(errors.ForbiddenError);
      expect(await active()).toBe(0);
    });

    it("a lied-about role is refused by the database (learner claiming coordinator)", async () => {
      expect(
        await refused(requests.requestEvidencePack(actor("l2", "coordinator"), e1, deps())),
      ).toBeInstanceOf(errors.ForbiddenError);
      expect(await active()).toBe(0);
    });

    it("one snapshot, one identity: a nested read as anyone else is refused", async () => {
      const ctx = await import("@/server/db/context");
      const me = { userId: people.coord.id, organizationId: R.id };
      // Same identity: the nested call runs in the snapshot's read-only transaction.
      const mode = await ctx.withDbSnapshot(me, () =>
        ctx.withDbContext(me, async (tx) => {
          const r = await tx.execute<{ iso: string; ro: string }>(
            sql`SELECT current_setting('transaction_isolation') AS iso,
                       current_setting('transaction_read_only') AS ro`,
          );
          return r.rows[0];
        }),
      );
      expect(mode).toEqual({ iso: "repeatable read", ro: "on" });
      for (const other of [
        { userId: people.l1.id, organizationId: R.id },
        { userId: people.coord.id, organizationId: B.id },
        {},
      ]) {
        await expect(
          ctx.withDbSnapshot(me, () => ctx.withDbContext(other, async () => "read")),
        ).rejects.toThrow(/differs from the enclosing snapshot/);
      }
      await expect(
        ctx.withDbSnapshot(me, () => ctx.withDbSnapshot(me, async () => "x")),
      ).rejects.toThrow(/cannot be nested/);
    });

    it("forged jobs given straight to the builder fail with permission_lost", async () => {
      const job = (over: Record<string, unknown>) => ({
        exportId: randomUUID(),
        claimToken: randomUUID(),
        attempt: 1,
        organizationId: R.id,
        requestedByUserId: people.l2.id,
        requesterRole: "learner",
        scope: "own" as "own" | "organization",
        reportType: "evidence_pack" as const,
        format: "zip" as "zip" | "csv",
        enrollmentId: e1 as string | null,
        parameters: {},
        createdAt: new Date(),
        ...over,
      });
      const signal = new AbortController().signal;
      const code = async (j: ReturnType<typeof job>) =>
        evidence.buildEvidencePack(j, { signal, storage: local }).then(
          () => "none",
          (e: unknown) => (e as { code?: string }).code,
        );
      // Another learner's enrollment, scope own.
      expect(await code(job({}))).toBe("permission_lost");
      // A learner pretending to be staff (the database role stays learner).
      expect(await code(job({ scope: "organization", requesterRole: "coordinator" }))).toBe(
        "permission_lost",
      );
      // Staff of B asking for R's enrollment in B's context.
      expect(
        await code(
          job({
            organizationId: B.id,
            requestedByUserId: people.coordB.id,
            requesterRole: "coordinator",
            scope: "organization",
          }),
        ),
      ).toBe("permission_lost");
      // An assessor (no reports:view).
      expect(
        await code(
          job({
            requestedByUserId: people.assessor.id,
            requesterRole: "assessor",
            scope: "organization",
          }),
        ),
      ).toBe("permission_lost");
      // Not an evidence pack ZIP.
      expect(await code(job({ format: "csv" }))).toBe("unsupported");
      expect(await code(job({ enrollmentId: null }))).toBe("unsupported");
    });
    it("the worker checks again: a coordinator demoted before the build -> permission_lost", async () => {
      const r = await requests.requestEvidencePack(actor("coord2"), e2, deps());
      await q(
        "UPDATE memberships SET role = 'assessor' WHERE organization_id = $1 AND user_id = $2",
        [R.id, people.coord2.id],
      );
      try {
        await worker.runExportWorker(workerDeps(), { exportId: r.exportId });
        expect(await exportRow(r.exportId)).toMatchObject({
          status: "failed",
          failure_code: "permission_lost",
          storage_key: null,
        });
      } finally {
        await q(
          "UPDATE memberships SET role = 'coordinator' WHERE organization_id = $1 AND user_id = $2",
          [R.id, people.coord2.id],
        );
      }
    });

    it("the worker checks again: a disabled learner -> permission_lost, nothing stored", async () => {
      const r = await requests.requestEvidencePack(actor("l2"), e2, deps());
      const before = await storedNames();
      await replica(() =>
        q(
          "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
          [R.id, people.l2.id],
        ),
      );
      try {
        await worker.runExportWorker(workerDeps(), { exportId: r.exportId });
        expect(await exportRow(r.exportId)).toMatchObject({
          status: "failed",
          failure_code: "permission_lost",
        });
        expect(await storedNames()).toEqual(before);
      } finally {
        await replica(() =>
          q(
            "UPDATE memberships SET status = 'active' WHERE organization_id = $1 AND user_id = $2",
            [R.id, people.l2.id],
          ),
        );
      }
    });
  });
  // ================================================================================= worker
  describe("the worker", () => {
    it("is registered for evidence_pack (and the CSV/PDF builders are unchanged)", () => {
      expect(typeof builders.EXPORT_BUILDERS.evidence_pack).toBe("function");
      for (const t of ["completion", "cohorts", "learners", "certificates"] as const) {
        expect(typeof builders.EXPORT_BUILDERS[t]).toBe("function");
      }
      expect(builders.EXPORT_BUILDERS.my_report).toBeUndefined();
    });

    it("an identical active request returns the same export", async () => {
      const a = await requests.requestEvidencePack(actor("coord"), e2, deps());
      const b = await requests.requestEvidencePack(actor("coord"), e2, deps());
      expect(b).toMatchObject({ exportId: a.exportId, created: false });
      expect(schedule).toHaveBeenCalledTimes(1);
    });

    it("an oversized ZIP is refused while building: too_large, nothing stored, never ready", async () => {
      const r = await requests.requestEvidencePack(actor("coord"), e1, deps());
      const before = await storedNames();
      const tiny: import("@/lib/report-exports/worker").ExportBuilder = (job, { signal }) =>
        evidence.buildEvidencePack(job, {
          signal,
          storage: local,
          limits: { maxFiles: 20, maxUncompressedBytes: 25 * 1024 * 1024, maxZipBytes: 2_000 },
        });
      const out = await worker.processNextExport(
        workerDeps({ builders: { evidence_pack: tiny } }),
        { exportId: r.exportId },
      );
      expect(out).toMatchObject({ kind: "failed", code: "too_large" });
      expect(await exportRow(r.exportId)).toMatchObject({
        status: "failed",
        failure_code: "too_large",
        storage_key: null,
        size_bytes: null,
      });
      expect(await storedNames()).toEqual(before);
      expect((await audits(r.exportId)).map((e) => e.action)).not.toContain(
        "report.evidence_pack_generated",
      );
    });

    it("a storage failure is retried and the partial file is removed", async () => {
      const r = await requests.requestEvidencePack(actor("coord"), e2, deps());
      const before = await storedNames();
      const failing = {
        put: async (key: string, bytes: Uint8Array, type: string) => {
          await files.put(key, bytes.subarray(0, 10), type);
          throw new Error("disk full");
        },
        delete: files.delete,
      };
      const out = await worker.processNextExport(workerDeps({ storage: failing }), {
        exportId: r.exportId,
      });
      expect(out).toMatchObject({ kind: "retry", code: "storage_unavailable" });
      expect(await exportRow(r.exportId)).toMatchObject({
        status: "queued",
        attempts: 1,
        storage_key: null,
      });
      expect(await storedNames()).toEqual(before);
      // The retry succeeds.
      await replica(() =>
        q("UPDATE report_exports SET next_attempt_at = now() WHERE id = $1", [r.exportId]),
      );
      expect(await worker.processNextExport(workerDeps(), { exportId: r.exportId })).toMatchObject({
        kind: "ready",
      });
    });

    it("CSV and PDF exports are unaffected (no evidence audit)", async () => {
      for (const format of ["csv", "pdf"] as const) {
        const r = await requests.requestReportExport(actor("coord"), "cohorts", format, {}, deps());
        if (r.status !== "ready") {
          await worker.runExportWorker(workerDeps(), { exportId: r.exportId });
        }
        expect(await exportRow(r.exportId)).toMatchObject({ status: "ready", format });
        expect((await audits(r.exportId)).map((e) => e.action)).not.toContain(
          "report.evidence_pack_generated",
        );
        await settle();
      }
    });
  });
});
