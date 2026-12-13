/**
 * Staged Drizzle migrations for deployments (used by deploy-migrate.mts).
 *
 * Why: drizzle-kit applies ALL pending migrations in ONE transaction. PostgreSQL refuses to use a
 * value added to an EXISTING enum type (ALTER TYPE ... ADD VALUE) before the transaction that
 * added it has committed (SQLSTATE 55P04 "unsafe use of new value"). A fresh database never hits
 * this (the type is created in the same transaction, which PostgreSQL allows), but a database
 * that is several migrations behind does - e.g. AWS at 0014 with 0028 (adds 'pass_assessment')
 * and 0035 (uses it) pending.
 *
 * How: the journal is cut into stages that END right after every migration containing
 * ALTER TYPE ... ADD VALUE. Each stage is one call to Drizzle's own migrator (the exact function
 * `drizzle-kit migrate` calls for PostgreSQL) on a temporary copy of the migrations folder whose
 * journal stops at that stage's last migration. Drizzle itself decides what is pending (newer
 * than the last recorded migration), runs it in one transaction and records its normal history
 * rows (same hash: the .sql files are byte-for-byte copies). Nothing is ever inserted into the
 * history by this script, nothing is skipped, and a failed stage rolls back completely - the
 * stages before it stay committed, so running again resumes where it stopped.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";

/** Same settings as drizzle.config.ts (`migrations: { schema: "drizzle", table: "__migrations" }`). */
export const MIGRATIONS_SCHEMA = "drizzle";
export const MIGRATIONS_TABLE = "__migrations";

export interface JournalEntry {
  idx: number;
  tag: string;
  when: number;
  breakpoints: boolean;
  [key: string]: unknown;
}
export interface Journal {
  entries: JournalEntry[];
  [key: string]: unknown;
}

/** ALTER TYPE <name> ADD VALUE [IF NOT EXISTS] '...' (comments removed first). */
const ADD_ENUM_VALUE = /\bALTER\s+TYPE\s+[^;]*?\bADD\s+VALUE\b/i;

const withoutComments = (sqlText: string) =>
  sqlText.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");

/** True when the migration adds a value to an enum type (later migrations need it committed). */
export function addsEnumValue(sqlText: string): boolean {
  return ADD_ENUM_VALUE.test(withoutComments(sqlText));
}

/**
 * Positions (0-based, inclusive) in the journal where a stage ends: after every migration that
 * adds an enum value, and always at the last migration. Pure; exported for tests.
 */
export function stageEnds(entries: readonly JournalEntry[], sqlOf: (tag: string) => string) {
  const ends: number[] = [];
  entries.forEach((entry, i) => {
    if (i < entries.length - 1 && addsEnumValue(sqlOf(entry.tag))) ends.push(i);
  });
  if (entries.length > 0) ends.push(entries.length - 1);
  return ends;
}

/** A copy of `folder` whose journal lists only the first `count` migrations. */
export function writeTruncatedFolder(
  folder: string,
  journal: Journal,
  count: number,
  target: string,
): void {
  mkdirSync(join(target, "meta"), { recursive: true });
  const entries = journal.entries.slice(0, count);
  for (const entry of entries) {
    copyFileSync(join(folder, `${entry.tag}.sql`), join(target, `${entry.tag}.sql`));
  }
  writeFileSync(join(target, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
}

interface HistoryRow {
  hash: string;
  created_at: string;
}

async function readHistory(pool: pg.Pool): Promise<HistoryRow[]> {
  const exists = await pool.query<{ ok: boolean }>("SELECT to_regclass($1) IS NOT NULL AS ok", [
    `${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`,
  ]);
  if (!exists.rows[0]?.ok) return [];
  const { rows } = await pool.query<HistoryRow>(
    `SELECT hash, created_at::text AS created_at FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}"
      ORDER BY created_at, id`,
  );
  return rows;
}

export interface HistoryCheck {
  recorded: number;
  expected: number;
  lastTag: string | null;
  /** Journal migrations up to the last recorded one that have no history row. */
  missing: string[];
  /** Recorded migrations whose file changed after they were applied (informational). */
  changedSinceApplied: string[];
}

/**
 * Compares the history with the journal: every migration up to the last recorded one must have
 * exactly one row (by created_at = the journal's `when`). Read-only.
 */
export async function checkHistory(pool: pg.Pool, folder: string): Promise<HistoryCheck> {
  const journal = JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8"),
  ) as Journal;
  const files = readMigrationFiles({ migrationsFolder: folder });
  const rows = await readHistory(pool);
  const last = rows.length ? Number(rows[rows.length - 1].created_at) : -1;
  const byWhen = new Map(rows.map((r) => [Number(r.created_at), r.hash]));
  const due = journal.entries
    .map((e, i) => ({ e, file: files[i] }))
    .filter((x) => x.e.when <= last);
  return {
    recorded: rows.length,
    expected: due.length,
    lastTag: due.at(-1)?.e.tag ?? null,
    missing: due.filter((x) => !byWhen.has(x.e.when)).map((x) => x.e.tag),
    changedSinceApplied: due
      .filter((x) => byWhen.has(x.e.when) && byWhen.get(x.e.when) !== x.file.hash)
      .map((x) => x.e.tag),
  };
}

export interface StagedRunResult {
  applied: string[];
  stages: number;
}

/**
 * Applies every pending migration of `folder`, committing after each enum-value migration.
 * Throws (after rolling back the current stage) on the first error; earlier stages stay applied.
 */
export async function runStagedMigrations(options: {
  connectionString: string;
  folder?: string;
  log?: (line: string) => void;
}): Promise<StagedRunResult> {
  const folder = options.folder ?? "./drizzle";
  const log = options.log ?? ((line: string) => console.log(line));
  const journal = JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8"),
  ) as Journal;
  const sqlOf = (tag: string) => readFileSync(join(folder, `${tag}.sql`), "utf8");
  const ends = stageEnds(journal.entries, sqlOf);
  const tagOf = new Map(journal.entries.map((e) => [e.when, e.tag]));

  const pool = new pg.Pool({ connectionString: options.connectionString, max: 1 });
  const db = drizzle(pool);
  const work = mkdtempSync(join(tmpdir(), "ct-migrate-"));
  const applied: string[] = [];
  try {
    const before = await readHistory(pool);
    const lastBefore = before.length ? Number(before[before.length - 1].created_at) : -1;
    const pending = journal.entries.filter((e) => e.when > lastBefore);
    log(
      `Migrations: ${journal.entries.length} in the journal, ${before.length} recorded, ` +
        `${pending.length} pending${pending.length ? ` (${pending[0].tag} .. ${pending.at(-1)!.tag})` : ""}`,
    );
    let stageNo = 0;
    for (const end of ends) {
      const stageLast = journal.entries[end];
      if (stageLast.when <= lastBefore) continue; // this stage was applied by an earlier run
      stageNo += 1;
      const target = join(work, `stage-${stageNo}`);
      writeTruncatedFolder(folder, journal, end + 1, target);
      const startRows = (await readHistory(pool)).length;
      try {
        // Drizzle's own migrator: one transaction, normal history rows.
        await migrate(db, {
          migrationsFolder: target,
          migrationsSchema: MIGRATIONS_SCHEMA,
          migrationsTable: MIGRATIONS_TABLE,
        });
      } catch (error) {
        const e = error as {
          code?: string;
          message?: string;
          cause?: { code?: string; message?: string };
        };
        const code = e.code ?? e.cause?.code ?? "unknown";
        const message = e.cause?.message ?? e.message ?? String(error);
        log(
          `❌ Stage ${stageNo} (up to ${stageLast.tag}) failed and was rolled back: ` +
            `SQLSTATE ${code}: ${message}`,
        );
        throw error;
      }
      const rows = await readHistory(pool);
      const now = rows.slice(startRows).map((r) => tagOf.get(Number(r.created_at)) ?? r.created_at);
      applied.push(...now);
      log(
        `✅ Stage ${stageNo} committed (up to ${stageLast.tag}): ` +
          (now.length ? `${now.length} applied (${now[0]} .. ${now.at(-1)})` : "nothing pending"),
      );
    }
    if (stageNo === 0) log("✅ No pending migrations.");
    return { applied, stages: stageNo };
  } finally {
    rmSync(work, { recursive: true, force: true });
    await pool.end();
  }
}

/** Read-only history summary for the deploy log (owner role; the app role cannot read it). */
export async function describeHistory(connectionString: string, folder = "./drizzle") {
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    return await checkHistory(pool, folder);
  } finally {
    await pool.end();
  }
}
