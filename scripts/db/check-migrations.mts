/**
 * Migration process checks (Step 6.3): `npm run db:check:migrations`
 *
 * Needs no database. Three checks:
 *  1. History    - `drizzle-kit check`: the migration journal and snapshots are consistent.
 *  2. Drift      - `drizzle-kit generate` must produce NOTHING new: every change to
 *                  src/server/db/schema.ts has a committed migration.
 *  3. Append-only - migrations that exist on the base branch are never edited, renamed or
 *                  deleted (a database that already ran a migration never runs it again, so
 *                  editing it silently makes environments differ). New migrations may be added,
 *                  and the journal may only gain entries at the end.
 *
 * Base for check 3: MIGRATIONS_BASE_REF (CI: the PR base branch, or the previous commit on a
 * push), otherwise origin/main. Compared with the working tree, so uncommitted edits count too.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

// This project's drizzle-kit (resolved from this file, so the checks also work when run
// against another checkout of the repository).
const DRIZZLE_KIT = fileURLToPath(
  new URL("../../node_modules/drizzle-kit/bin.cjs", import.meta.url),
);
const MIGRATIONS_DIR = "drizzle";
const JOURNAL = `${MIGRATIONS_DIR}/meta/_journal.json`;

const failures: string[] = [];

function run(command: string, args: string[]): { status: number; stdout: string; output: string } {
  // stdin ignored: drizzle-kit must never wait for an interactive answer (e.g. in CI).
  const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    // For parsing: stdout only (git prints warnings, e.g. about line endings, on stderr).
    stdout: result.stdout.trim(),
    // For display: everything.
    output: `${result.stdout}${result.stderr}`.trim(),
  };
}

const git = (...args: string[]) => run("git", args).stdout;
const gitStatusCode = (...args: string[]) => run("git", args).status;
const drizzleKit = (...args: string[]) => run(process.execPath, [DRIZZLE_KIT, ...args]);
const migrationFilesStatus = () =>
  git("status", "--porcelain", "--untracked-files=all", "--", MIGRATIONS_DIR);

function section(title: string) {
  console.log(`\n== ${title}`);
}

// ------------------------------------------------------------------------- 1. history
section("1. Migration history (drizzle-kit check)");
{
  const { status, output } = drizzleKit("check");
  console.log(output);
  if (status !== 0)
    failures.push("drizzle-kit check failed: the migration history is inconsistent.");
}

// --------------------------------------------------------------------------- 2. drift
section("2. Schema drift (drizzle-kit generate must create nothing)");
{
  const before = migrationFilesStatus();
  const { status, output } = drizzleKit("generate");
  const after = migrationFilesStatus();
  console.log(output.split("\n").slice(-3).join("\n"));
  if (status !== 0) {
    failures.push("drizzle-kit generate failed (see output above).");
  } else if (after !== before) {
    const created = after
      .split("\n")
      .filter((line) => line && !before.split("\n").includes(line))
      .map((line) => `   ${line}`)
      .join("\n");
    failures.push(
      "src/server/db/schema.ts has changes without a migration. drizzle-kit just generated:\n" +
        `${created}\n   Review it: commit it with your schema change, or delete it if unintended.`,
    );
  } else {
    console.log("No drift: the schema matches the committed migrations.");
  }
}

// --------------------------------------------------------------------- 3. append-only
section("3. Append-only migrations");
{
  const base = process.env.MIGRATIONS_BASE_REF || "origin/main";
  if (/^0+$/.test(base)) {
    // GitHub sends all zeros as "before" for the first push of a new branch.
    console.log("No previous commit to compare with (first push of a branch): skipped.");
  } else if (gitStatusCode("rev-parse", "--verify", "--quiet", `${base}^{commit}`) !== 0) {
    failures.push(
      `Base ${base} not found. Fetch it (git fetch origin) or set MIGRATIONS_BASE_REF.`,
    );
  } else {
    console.log(`Comparing ${MIGRATIONS_DIR}/ with ${base} (including uncommitted changes).`);
    const failuresBefore = failures.length;
    const output = git("diff", "--name-status", "--no-renames", base, "--", MIGRATIONS_DIR);
    for (const line of output.split("\n").filter(Boolean)) {
      const [status, file] = line.split("\t");
      if (status === "A") continue; // new migration / snapshot: allowed
      if (status === "M" && file === JOURNAL) {
        const old = JSON.parse(git("show", `${base}:${JOURNAL}`));
        const now = existsSync(JOURNAL) ? JSON.parse(readFileSync(JOURNAL, "utf8")) : null;
        const sameHeader = now && old.dialect === now.dialect && old.version === now.version;
        const prefixKept =
          now &&
          old.entries.every((entry: unknown, i: number) =>
            isDeepStrictEqual(entry, now.entries[i]),
          );
        if (!sameHeader || !prefixKept) {
          failures.push(
            `${JOURNAL}: existing entries were changed or removed (only new entries at the end are allowed).`,
          );
        }
        continue;
      }
      const what = status === "D" ? "deleted or renamed" : "modified";
      failures.push(
        `${file} was ${what}. Existing migrations are append-only: add a NEW migration instead.`,
      );
    }
    if (failures.length === failuresBefore) console.log("OK: existing migrations are unchanged.");
  }
}

// --------------------------------------------------------------------------- result
console.log("");
if (failures.length > 0) {
  console.error(`❌ Migration checks failed:\n${failures.map((f) => ` - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("✅ Migration checks passed (history, drift, append-only).");
