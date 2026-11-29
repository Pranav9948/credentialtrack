import { describe, expect, it } from "vitest";
import {
  FK_INDEX_ALLOWLIST,
  expectedIndexProblems,
  foreignKeyIndexProblems,
  isCoveredByIndex,
  tenantTableProblems,
  type ForeignKeyRow,
  type IndexRow,
  type TableRow,
} from "../db/schema-guards";

/**
 * Guard logic with MOCKED catalog rows (no database). The same guards run against the real
 * catalog in tests/db/schema-integrity.test.ts.
 */
const fk = (table: string, name: string, ...columns: string[]): ForeignKeyRow => ({
  table,
  name,
  columns,
});
const ix = (table: string, name: string, columns: string[], extra: Partial<IndexRow> = {}) =>
  ({ table, name, columns, unique: false, predicate: null, valid: true, ...extra }) as IndexRow;
const table = (name: string, extra: Partial<TableRow> = {}): TableRow => ({
  table: name,
  rlsEnabled: true,
  rlsForced: true,
  policies: 2,
  organizationIdNotNull: true,
  ...extra,
});

describe("foreign keys need a covering index", () => {
  const enrollmentsFk = fk("enrollments", "enrollments_cohort_fk", "cohort_id");

  it("accepts an index that starts with the FK columns (single and composite, any order)", () => {
    expect(
      isCoveredByIndex(enrollmentsFk, [ix("enrollments", "a", ["cohort_id", "user_id"])]),
    ).toBe(true);
    const composite = fk("cohorts", "c_fk", "organization_id", "program_id");
    expect(
      isCoveredByIndex(composite, [ix("cohorts", "b", ["program_id", "organization_id"])]),
    ).toBe(true);
  });

  it.each([
    ["no index at all", []],
    ["index on another table", [ix("cohorts", "x", ["cohort_id"])]],
    ["FK column not leading", [ix("enrollments", "x", ["user_id", "cohort_id"])]],
    [
      "partial index",
      [ix("enrollments", "x", ["cohort_id"], { predicate: "(status = 'active')" })],
    ],
    ["invalid index", [ix("enrollments", "x", ["cohort_id"], { valid: false })]],
  ])("rejects: %s", (_label, indexes) => {
    expect(isCoveredByIndex(enrollmentsFk, indexes)).toBe(false);
    const problems = foreignKeyIndexProblems({ foreignKeys: [enrollmentsFk], indexes }, {});
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/enrollments_cohort_fk.*no covering index/);
  });

  it("allowlisted FKs pass; stale allowlist entries are reported", () => {
    const reason = { enrollments_cohort_fk: "test reason" };
    expect(foreignKeyIndexProblems({ foreignKeys: [enrollmentsFk], indexes: [] }, reason)).toEqual(
      [],
    );
    // Now indexed: the entry must be removed.
    expect(
      foreignKeyIndexProblems(
        { foreignKeys: [enrollmentsFk], indexes: [ix("enrollments", "a", ["cohort_id"])] },
        reason,
      ),
    ).toEqual([expect.stringMatching(/now indexed: remove it/)]);
    // The FK no longer exists.
    expect(foreignKeyIndexProblems({ foreignKeys: [], indexes: [] }, reason)).toEqual([
      expect.stringMatching(/matches no foreign key/),
    ]);
  });

  it("every allowlist entry states a reason", () => {
    for (const reason of Object.values(FK_INDEX_ALLOWLIST))
      expect(reason.length).toBeGreaterThan(20);
  });
});

describe("tenant tables must be protected by RLS", () => {
  it("a correct tenant table, and a non-tenant table, pass", () => {
    expect(
      tenantTableProblems([
        table("cohorts"),
        table("users", { organizationIdNotNull: null, policies: 0, rlsEnabled: false }),
      ]),
    ).toEqual([]);
  });

  it.each([
    ["RLS not enabled", { rlsEnabled: false }, /not enabled/],
    ["RLS not forced", { rlsForced: false }, /not FORCED/],
    ["no policies", { policies: 0 }, /no RLS policies/],
    ["nullable organization_id", { organizationIdNotNull: false }, /NOT NULL/],
  ] as const)("reports %s", (_label, change, message) => {
    expect(tenantTableProblems([table("cohorts", change)])).toEqual([
      expect.stringMatching(message),
    ]);
  });
});

describe("hot-path indexes must keep their definition", () => {
  const expected = [
    {
      table: "invitations",
      name: "open_key",
      columns: ["organization_id", "email"],
      unique: true,
      predicate: "(revoked_at IS NULL)",
      usedBy: "test",
    },
  ];
  const good = ix("invitations", "open_key", ["organization_id", "email"], {
    unique: true,
    predicate: "(revoked_at IS NULL)",
  });

  it("passes when the index matches", () => {
    expect(expectedIndexProblems([good], expected)).toEqual([]);
  });

  it.each<[string, IndexRow[], RegExp]>([
    ["missing", [], /missing \(needed by: test\)/],
    ["different columns", [{ ...good, columns: ["email", "organization_id"] }], /columns are/],
    ["no longer unique", [{ ...good, unique: false }], /unique should be true/],
    ["WHERE clause dropped", [{ ...good, predicate: null }], /WHERE clause is none/],
    ["invalid", [{ ...good, valid: false }], /not valid/],
  ])("reports: %s", (_label, indexes, message) => {
    expect(expectedIndexProblems(indexes, expected)).toEqual([expect.stringMatching(message)]);
  });
});
