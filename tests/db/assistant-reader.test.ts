import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { PDFDocument, StandardFonts } from "pdf-lib";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FILE_TYPES } from "@/lib/file-rules";
import { readPieces } from "@/server/assistant/isolated";
import { materialFileReader } from "@/server/assistant/material-file";
import {
  PURGE_BATCH,
  createPgReaderStore,
  readerPoolConfig,
  runReader,
} from "@/server/assistant/reader";
import { captureLogs, logger } from "@/server/log/logger";
import { LocalFileStorage } from "@/server/storage/local";
import { APP_ROLE, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireAssistantQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 14.3: the reader with the real database, the real queue and real files on the local disk.
 * It works like in production: the app role, an own connection, every statement committed. All
 * files and names are invented. Each test has an organization of its own, deleted afterwards.
 */
const PDF = FILE_TYPES.pdf.mimeType;
const DOCX = FILE_TYPES.docx.mimeType;
const PPTX = FILE_TYPES.pptx.mimeType;
const SECRET = "s".repeat(40);

const TYPES = { "[Content_Types].xml": strToU8("<Types></Types>") };
const docx = (text: string) =>
  zipSync({
    ...TYPES,
    "word/document.xml": strToU8(`<w:document><w:p><w:t>${text}</w:t></w:p></w:document>`),
  });
const pptx = (text: string) =>
  zipSync({
    ...TYPES,
    "ppt/presentation.xml": strToU8('<p:presentation><p:sldId r:id="r1"/></p:presentation>'),
    "ppt/_rels/presentation.xml.rels": strToU8(
      '<Relationships><Relationship Id="r1" Target="slides/slide1.xml"/></Relationships>',
    ),
    "ppt/slides/slide1.xml": strToU8(`<p:sld><a:p><a:t>${text}</a:t></a:p></p:sld>`),
  });
async function pdf(...pages: string[]) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) doc.addPage().drawText(text, { x: 40, y: 700, size: 11, font });
  return doc.save();
}

describe.skipIf(!hasTestDatabase)("assistant reader (real PostgreSQL and files)", () => {
  let admin: pg.Client;
  let pool: pg.Pool;
  let release: (() => Promise<void>) | undefined;
  let dir: string;
  let storage: LocalFileStorage;
  let org: Org;

  beforeAll(async () => {
    release = await acquireAssistantQueueLock();
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    const { rows } = await admin.query("SELECT current_database() AS name");
    expect(rows[0].name).toBe("credentialtrack_test");
    pool = new pg.Pool(readerPoolConfig(TEST_DB.app!));
    dir = await mkdtemp(path.join(tmpdir(), "ct-reader-"));
    storage = new LocalFileStorage({ rootDir: "files", secret: SECRET, cwd: dir });
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
    await admin?.end();
    await release?.();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const newOrg = async () => {
    await admin.query("BEGIN");
    const o = await new Session(admin).createOrg("air");
    // Committed events would be claimed by the event processor tests (as in reminders.test.ts).
    await admin.query("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
    await admin.query("COMMIT");
    return o;
  };
  const deleteOrg = async (o: Org) => {
    await admin.query("DELETE FROM organizations WHERE id = $1", [o.id]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [
      [o.owner, o.admin, o.coordinator, o.learner1, o.learner2],
    ]);
  };
  beforeEach(async () => {
    org = await newOrg();
  });
  afterEach(() => deleteOrg(org));

  /** One statement as a person of the organization, committed. */
  async function as(user: string, sql: string, params: unknown[]) {
    await admin.query("BEGIN");
    try {
      const result = await new Session(admin).as(APP_ROLE, sql, params, {
        userId: user,
        orgId: org.id,
      });
      await admin.query("COMMIT");
      return result;
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  }
  /** A published material with its file. `file: null`: the file is missing. */
  async function material(file: Uint8Array | null, mimeType: string, sizeBytes?: number) {
    const m = { id: randomUUID(), key: `${org.id}/${randomUUID()}` };
    if (file) await storage.put("files", m.key, file, { contentType: mimeType });
    const course = randomUUID();
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(
      `INSERT INTO courses (id, organization_id, program_id, name, position)
       VALUES ($1::uuid, $2, $3, 'Course ' || $1::text, (random() * 9000)::int)`,
      [course, org.id, org.program],
    );
    await admin.query(
      `INSERT INTO materials (id, organization_id, program_id, course_id, title, file_name,
                              mime_type, size_bytes, storage_key, status, sha256)
       VALUES ($1,$2,$3,$4,'Titel Kowalski','kowalski-file',$5,$6,$7,'available',$8)`,
      [
        ...[m.id, org.id, org.program, course, mimeType],
        ...[sizeBytes ?? file?.length ?? 100, m.key, "a".repeat(64)],
      ],
    );
    await admin.query("COMMIT");
    return m;
  }
  const approve = (id: string) =>
    as(org.coordinator, "SELECT app.assistant_approve_material($1,$2,true)", [org.id, id]);
  async function approved(...args: Parameters<typeof material>) {
    const m = await material(...args);
    await approve(m.id);
    return m;
  }
  const state = async (id: string) =>
    (
      await admin.query(
        `SELECT status, attempts, failure_code AS code, chunk_count AS pieces,
                next_attempt_at IS NOT NULL AS planned
           FROM assistant_materials WHERE material_id = $1`,
        [id],
      )
    ).rows[0];
  const pieces = async (id: string) =>
    (
      await admin.query(
        "SELECT page, content FROM assistant_chunks WHERE material_id = $1 ORDER BY position",
        [id],
      )
    ).rows;
  /** One run like the Lambda's. */
  const run = (over: Partial<Parameters<typeof runReader>[0]> = {}) =>
    runReader({
      store: createPgReaderStore(pool),
      readFile: materialFileReader(storage),
      readPieces,
      log: logger,
      ...over,
    });

  it("reads PDF, Word and PowerPoint, and a learner finds the text with its page", async () => {
    const files = {
      pdf: await approved(await pdf("Welcome to the training.", "Wash hands for 20 seconds."), PDF),
      docx: await approved(docx("Change gloves between patients."), DOCX),
      pptx: await approved(pptx("Wear an apron for this task."), PPTX),
    };
    expect(await run()).toMatchObject({ ready: 3, failed: 0, stopped: "done" });
    expect(await pieces(files.pdf.id)).toEqual([
      { page: 1, content: "Welcome to the training." },
      { page: 2, content: "Wash hands for 20 seconds." },
    ]);
    expect(await pieces(files.docx.id)).toEqual([
      { page: null, content: "Change gloves between patients." },
    ]);
    expect(await pieces(files.pptx.id)).toEqual([
      { page: 1, content: "Wear an apron for this task." },
    ]);

    await as(org.owner, "SELECT app.assistant_set_enabled($1,true)", [org.id]);
    const started = await as(org.learner1, "SELECT * FROM app.assistant_start_question($1)", [
      org.id,
    ]);
    const found = await as(
      org.learner1,
      "SELECT material_id, page FROM app.assistant_search($1,$2,'washing')",
      [org.id, started.rows[0].request_id],
    );
    expect(found.rows).toEqual([{ material_id: files.pdf.id, page: 2 }]);
    expect(await run()).toMatchObject({ ready: 0, failed: 0 }); // nothing twice
  });

  it("every bad file ends as failed with its code, without text, and stops nobody", async () => {
    const good = docx("Change gloves between patients.");
    const cases = [
      [await approved(strToU8("%PDF-1.7 broken"), PDF), "broken_file"],
      [await approved(good, PPTX), "broken_file"], // another kind than it says
      [await approved(good, DOCX, good.length + 1), "broken_file"], // not the file of the upload
      [await approved(good, DOCX, good.length - 1), "broken_file"],
      [await approved(await pdf("", ""), PDF), "no_text"], // like a scan
      [await approved(docx(""), DOCX), "no_text"],
      [
        await approved(
          zipSync({ ...TYPES, "word/document.xml": new Uint8Array(21 * 1024 * 1024) }),
          DOCX,
        ),
        "too_large",
      ],
    ] as const;
    const last = await approved(good, DOCX);
    expect(await run()).toMatchObject({ ready: 1, failed: cases.length, stopped: "done" });
    for (const [{ id }, code] of cases) {
      expect(await state(id)).toMatchObject({ status: "failed", code, pieces: null });
      expect(await pieces(id)).toEqual([]);
    }
    expect(await state(last.id)).toMatchObject({ status: "ready" });
    // Final: not tried again by itself, but after a new approval.
    expect(await run()).toMatchObject({ ready: 0, failed: 0 });
    await approve(cases[0][0].id);
    expect(await state(cases[0][0].id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("other file types cannot be approved, and are never read if they get into the list", async () => {
    for (const kind of ["xlsx", "png", "jpeg", "mp4"] as const) {
      const m = await material(null, FILE_TYPES[kind].mimeType);
      await expect(approve(m.id)).rejects.toMatchObject({ code: "23514" });
    }
    const m = await approved(docx("Change gloves between patients."), DOCX);
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("UPDATE materials SET mime_type = $2 WHERE id = $1", [
      m.id,
      FILE_TYPES.xlsx.mimeType,
    ]);
    await admin.query("COMMIT");
    expect(await run()).toMatchObject({ failed: 1 });
    expect(await state(m.id)).toMatchObject({ status: "failed", code: "broken_file" });
  });

  it("a missing file is tried three times, later and later, then it is failed", async () => {
    const m = await approved(null, DOCX);
    const due = () =>
      admin.query("UPDATE assistant_materials SET next_attempt_at = now() WHERE material_id = $1", [
        m.id,
      ]);
    for (const attempts of [1, 2]) {
      expect(await run()).toMatchObject({ postponed: 1, failed: 0 });
      expect(await state(m.id)).toMatchObject({ status: "queued", attempts, planned: true });
      expect(await run()).toMatchObject({ postponed: 0 }); // not before its time
      await due();
    }
    expect(await run()).toMatchObject({ postponed: 0, failed: 1 });
    expect(await state(m.id)).toMatchObject({
      status: "failed",
      attempts: 3,
      code: "storage_unavailable",
    });
  });

  it("approval taken back while reading: nothing is saved", async () => {
    const m = await approved(docx("Change gloves between patients."), DOCX);
    const withdrawn = await run({
      readPieces: async (...args) => {
        await as(org.admin, "SELECT app.assistant_withdraw_material($1,$2)", [org.id, m.id]);
        return readPieces(...args);
      },
    });
    expect(withdrawn).toMatchObject({ lost: 1, ready: 0, stopped: "done" });
    expect(await pieces(m.id)).toEqual([]);
    expect(await state(m.id)).toBeUndefined();
  });

  it("a crashed reader blocks nothing: taken over after 10 minutes, failed after 3 tries", async () => {
    const m = await approved(docx("Change gloves between patients."), DOCX);
    const store = createPgReaderStore(pool);
    const later = () =>
      admin.query(
        "UPDATE assistant_materials SET claimed_at = claimed_at - interval '11 minutes' WHERE material_id = $1",
        [m.id],
      );
    const first = (await store.claim())!; // and then this reader is gone
    expect(first).toMatchObject({ materialId: m.id, attempt: 1 });
    expect(await store.claim()).toBeNull();
    await later();
    const second = (await store.claim())!;
    expect(second).toMatchObject({ materialId: m.id, attempt: 2 });
    // The first one wakes up: its result and its report are refused.
    expect(await store.complete(first, [{ page: null, content: "old" }])).toBe(false);
    expect(await store.fail(first, "broken_file")).toBeNull();
    await later();
    expect((await store.claim())?.attempt).toBe(3);
    await later();
    expect(await run()).toMatchObject({ ready: 0 });
    expect(await state(m.id)).toMatchObject({ status: "failed", code: "stale" });
    expect(await pieces(m.id)).toEqual([]);
  });

  it("two readers at the same moment read every file exactly once", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      ids.push((await approved(docx(`Change gloves between patients, rule ${i}.`), DOCX)).id);
    }
    const other = new pg.Pool(readerPoolConfig(TEST_DB.app!));
    try {
      const results = await Promise.all([run(), run({ store: createPgReaderStore(other) })]);
      expect(results[0].ready + results[1].ready).toBe(ids.length);
      expect(results.every((r) => r.lost + r.failed + r.postponed === 0)).toBe(true);
    } finally {
      await other.end();
    }
    for (const id of ids) expect(await pieces(id)).toHaveLength(1);
  });

  it("deletes log rows older than 90 days in every organization, and nothing else", async () => {
    const second = await newOrg();
    try {
      const m = await approved(docx("Change gloves between patients."), DOCX);
      await run();
      const add = (o: Org, n: number, age: string) =>
        admin.query(
          `INSERT INTO assistant_requests (organization_id, asked_at)
           SELECT $1, now() - $3::interval FROM generate_series(1, $2)`,
          [o.id, n, age],
        );
      await add(org, 2 * PURGE_BATCH + 1, "90 days 1 second"); // three batches
      await add(second, 3, "400 days");
      await add(org, 2, "89 days 23 hours 59 minutes");
      await add(second, 1, "1 day");
      // Every audit entry has an organization (NOT NULL). Count this test's two organizations plus
      // every assistant.* entry anywhere: the reader and the purge can only write those, and only
      // files holding the assistant queue lock (held here) write them. Other files running in
      // parallel write other audit entries, so a count of the whole table would race.
      const audit = async () =>
        (
          await admin.query(
            `SELECT count(*)::int AS n FROM audit_events
              WHERE organization_id = ANY($1) OR action LIKE 'assistant.%'`,
            [[org.id, second.id]],
          )
        ).rows[0].n;
      const auditBefore = await audit();

      expect(await run()).toMatchObject({
        purged: 2 * PURGE_BATCH + 4,
        purgeComplete: true,
        stopped: "done",
      });
      const { rows } = await admin.query(
        `SELECT organization_id AS id, count(*)::int AS n FROM assistant_requests
          WHERE organization_id = ANY($1) GROUP BY 1`,
        [[org.id, second.id]],
      );
      expect(new Map(rows.map((r) => [r.id, r.n]))).toEqual(
        new Map([
          [org.id, 2],
          [second.id, 1],
        ]),
      );
      expect(await pieces(m.id)).toHaveLength(1);
      expect(await audit()).toBe(auditBefore);
      expect(await run()).toMatchObject({ purged: 0, purgeComplete: true });
    } finally {
      await deleteOrg(second);
    }
  }, 30_000);

  it("no text, title, file name or key in the log or audit log; details are hidden", async () => {
    const text = "Change gloves. Ask jan.kowalski@example.org, Medicare 2123 45670 1.";
    const good = await approved(docx(text), DOCX);
    const bad = [
      await approved(strToU8("kowalski"), DOCX),
      await approved(null, DOCX),
      await approved(docx("&#0;&#xD800;Kowalski changes gloves every time."), DOCX),
    ];
    const { result, lines, text: log } = await captureLogs(() => run());
    expect(result).toMatchObject({ ready: 2, failed: 1, postponed: 1 });
    expect(lines.length).toBeGreaterThanOrEqual(5);
    expect(await pieces(good.id)).toEqual([
      { page: null, content: "Change gloves. Ask [email removed], Medicare [number removed]." },
    ]);
    const audit = await admin.query(
      "SELECT json_agg(e)::text AS text FROM audit_events e WHERE organization_id = $1",
      [org.id],
    );
    const left = await admin.query(
      "SELECT json_agg(m)::text AS text FROM assistant_materials m WHERE organization_id = $1",
      [org.id],
    );
    for (const output of [log, audit.rows[0].text, left.rows[0].text] as string[]) {
      expect(output.toLowerCase()).not.toMatch(/kowalski|gloves|medicare|example\.org/);
      for (const { key } of [good, ...bad]) expect(output).not.toContain(key.split("/")[1]);
    }
  });

  it("the local command does the same work, with the reading thread", async () => {
    const m = await approved(await pdf("Wash your hands for 20 seconds."), PDF);
    const bad = await approved(strToU8("kowalski"), DOCX);
    const start = (env: Partial<Record<string, string>>) =>
      spawnSync(
        process.execPath,
        [
          ...["--conditions=react-server", "--experimental-transform-types", "--no-warnings"],
          ...["--import", "./scripts/lib/register-src-hooks.mjs", "scripts/assistant/run.mts"],
        ],
        {
          encoding: "utf8",
          timeout: 60_000,
          // Only these settings: never those of .env.local.
          env: {
            PATH: process.env.PATH ?? "",
            SYSTEMROOT: process.env.SYSTEMROOT ?? "",
            NODE_ENV: "test",
            DATABASE_URL: TEST_DB.app!,
            FILE_STORAGE_DRIVER: "local",
            FILE_STORAGE_SIGNING_SECRET: SECRET,
            FILE_STORAGE_LOCAL_DIR: path.join(dir, "files"),
            ...env,
          },
        },
      );
    for (const env of [
      { FILE_STORAGE_DRIVER: "s3" },
      { NODE_ENV: "production" },
      { DATABASE_URL: "postgres://app:hidden@db.example.com/x" },
    ]) {
      const refused = start(env);
      expect(refused.status).toBe(2);
      expect(refused.stderr + refused.stdout).not.toMatch(/hidden|example\.com/);
    }
    const done = start({});
    expect(done.status, done.stderr).toBe(0);
    expect(done.stderr).toBe("");
    expect(done.stdout).not.toMatch(/Wash|kowalski/i);
    expect(await pieces(m.id)).toEqual([{ page: 1, content: "Wash your hands for 20 seconds." }]);
    expect(await state(bad.id)).toMatchObject({ status: "failed", code: "broken_file" });
  }, 90_000);
});
