import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it } from "vitest";
import {
  addsEnumValue,
  stageEnds,
  writeTruncatedFolder,
  type Journal,
  type JournalEntry,
} from "../../scripts/db/staged-migrate.mts";

/**
 * Stage planning for deployment migrations (scripts/db/staged-migrate.mts). The real database
 * behaviour (55P04 on a database several migrations behind, resume after a failed stage) is
 * exercised against a disposable PostgreSQL database; see docs/DEPLOYMENT.md.
 */
const entry = (idx: number, tag: string): JournalEntry => ({
  idx,
  tag,
  when: 1_000 + idx,
  breakpoints: true,
  version: "7",
});

describe("addsEnumValue", () => {
  it("finds ALTER TYPE ... ADD VALUE in any case and spacing", () => {
    expect(addsEnumValue(`ALTER TYPE "public"."x" ADD VALUE 'a';`)).toBe(true);
    expect(addsEnumValue(`alter  type x\n  add value if not exists 'a';`)).toBe(true);
  });
  it("ignores other ALTER TYPE forms, other ADD VALUE text and comments", () => {
    expect(addsEnumValue(`ALTER TYPE x RENAME VALUE 'a' TO 'b';`)).toBe(false);
    expect(addsEnumValue(`ALTER TYPE x OWNER TO y; INSERT INTO t VALUES ('ADD VALUE');`)).toBe(
      false,
    );
    expect(addsEnumValue(`-- ALTER TYPE x ADD VALUE 'a'\nSELECT 1;`)).toBe(false);
    expect(addsEnumValue(`/* ALTER TYPE x ADD VALUE 'a' */ SELECT 1;`)).toBe(false);
  });
});

describe("stageEnds", () => {
  const entries = ["a", "b_enum", "c", "d", "e_enum", "f"].map((t, i) => entry(i, t));
  const sqlOf = (tag: string) =>
    tag.endsWith("_enum") ? "ALTER TYPE k ADD VALUE 'v';" : "SELECT 1;";

  it("ends a stage right after every enum migration, and at the last migration", () => {
    expect(stageEnds(entries, sqlOf)).toEqual([1, 4, 5]);
  });
  it("an enum migration that is last gives one final stage, not two", () => {
    expect(stageEnds(entries.slice(0, 5), sqlOf)).toEqual([1, 4]);
  });
  it("no enum migrations: one stage; empty journal: no stages", () => {
    expect(stageEnds(entries.slice(2, 4), sqlOf)).toEqual([1]);
    expect(stageEnds([], sqlOf)).toEqual([]);
  });

  it("the real journal: stages end after 0022, 0028, 0058 and 0060, then at the last migration", () => {
    const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as Journal;
    const ends = stageEnds(journal.entries, (tag) => readFileSync(`drizzle/${tag}.sql`, "utf8"));
    const tags = ends.map((i) => journal.entries[i].tag);
    expect(tags.slice(0, -1)).toEqual([
      "0022_revoke_hour_approvals",
      "0028_new_requirement_types",
      "0058_reminders",
      "0060_automation",
    ]);
    expect(ends.at(-1)).toBe(journal.entries.length - 1);
  });
});

describe("writeTruncatedFolder", () => {
  it("copies the first N migrations byte for byte, so Drizzle records the same hashes", () => {
    const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as Journal;
    const target = mkdtempSync(join(tmpdir(), "ct-staged-test-"));
    try {
      writeTruncatedFolder("drizzle", journal, 29, target);
      const full = readMigrationFiles({ migrationsFolder: "drizzle" });
      const part = readMigrationFiles({ migrationsFolder: target });
      expect(part).toHaveLength(29);
      expect(part.map((m) => [m.hash, m.folderMillis])).toEqual(
        full.slice(0, 29).map((m) => [m.hash, m.folderMillis]),
      );
      expect(readdirSync(target).filter((f) => f.endsWith(".sql"))).toHaveLength(29);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});
