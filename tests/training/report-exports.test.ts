import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stage 12.6: "My exports" without a database - the loaders (exact function, parameters,
 * read-only, permission checks before any query), row mapping, error mapping, and the rendered
 * screens (status text, failure and retry wording, the download control only when downloadable,
 * empty states, dark-mode pairs, responsive table) and the page's loading state.
 * tests/db/report-exports.test.ts covers the real functions.
 */

const calls: { sql: string; params: unknown[]; options: unknown }[] = [];
let answer: Record<string, unknown>[] = [];
let failWith: unknown = null;
vi.mock("@/server/db/context", () => ({
  withDbContext: vi.fn(async (_ctx: unknown, work: (tx: unknown) => unknown, options: unknown) => {
    if (failWith) throw failWith;
    return work({
      execute: async (q: SQL) => {
        const { sql, params } = new PgDialect().sqlToQuery(q);
        calls.push({ sql: sql.replace(/\s+/g, " "), params, options });
        return { rows: answer };
      },
    });
  }),
}));
const requireOrgPermission = vi.fn();
vi.mock("@/server/authz/org-access", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requireOrgPermission: (...args: unknown[]) => requireOrgPermission(...args),
}));
vi.mock("@/server/exports/local-worker", () => ({ scheduleExportWork: vi.fn() }));

const service = await import("@/server/exports/service");
const views = await import("@/app/org/[slug]/_training/export-views");
const { default: ExportsPage } = await import("@/app/org/[slug]/reports/exports/page");
const { TRAINING_PAGE_PERMISSIONS } = await import("@/server/training/ui-permissions");
const { ForbiddenError, UnavailableError, InternalError } = await import("@/server/errors");

const ORG = "00000000-0000-4000-8000-0000000000aa";
const USER = "00000000-0000-4000-8000-0000000000bb";
const E1 = "00000000-0000-4000-8000-000000000001";
const actor = (role: "owner" | "admin" | "coordinator" | "assessor" | "learner") => ({
  user: { id: USER },
  org: { id: ORG },
  role,
});
const html = (el: ReactElement) => renderToString(el).replace(/<!-- -->/g, "");
const t0 = new Date("2026-12-01T10:00:00Z");
const myRow = (over: Record<string, unknown> = {}) => ({
  export_id: E1,
  scope: "organization",
  report_type: "learners",
  format: "csv",
  status: "ready",
  attempts: 1,
  max_attempts: 3,
  failure_code: null,
  row_count: 1234,
  size_bytes: 52_000,
  sha256: "a".repeat(64),
  created_at: t0,
  started_at: t0,
  completed_at: t0,
  expires_at: new Date("2026-12-08T10:00:00Z"),
  next_attempt_at: null,
  downloadable: true,
  total_count: "1",
  ...over,
});
const page = <T>(
  items: T[],
  over: Partial<{ page: number; total: number; hasNext: boolean }> = {},
) => ({
  items,
  page: 1,
  pageSize: 20,
  total: items.length,
  hasNext: false,
  hasPrevious: false,
  ...over,
});

beforeEach(() => {
  calls.length = 0;
  answer = [];
  failWith = null;
  requireOrgPermission.mockReset();
});

// ================================================================== loaders
describe("loaders", () => {
  it("listMyExports: one read-only call of app.my_report_exports with the session's organization", async () => {
    answer = [myRow()];
    const result = await service.listMyExports(actor("coordinator"), 3);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("app.my_report_exports($1::uuid, $2::integer, $3::integer)");
    expect(calls[0].params).toEqual([ORG, 20, 40]);
    expect(calls[0].options).toEqual({ accessMode: "read only" });
    expect(calls[0].params).not.toContain(USER); // the database uses the session user
    expect(result).toMatchObject({ page: 3, pageSize: 20, total: 1, hasPrevious: true });
    expect(result.items[0]).toMatchObject({
      exportId: E1,
      reportType: "learners",
      status: "ready",
      rowCount: 1234,
      downloadable: true,
      failureMessage: null,
    });
    expect(Object.keys(result.items[0])).not.toContain("sha256");
  });

  it("assessors and learners are refused before any query", async () => {
    for (const role of ["assessor", "learner"] as const) {
      await expect(service.listMyExports(actor(role))).rejects.toBeInstanceOf(ForbiddenError);
      await expect(service.listOrganizationExports(actor(role))).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    }
    await expect(service.listOrganizationExports(actor("coordinator"))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(calls).toHaveLength(0);
  });

  it("listOrganizationExports: owners and admins, metadata only", async () => {
    answer = [
      {
        export_id: E1,
        requested_by_name: "Ana Coordinator",
        requested_by_me: false,
        scope: "organization",
        report_type: "certificates",
        format: "csv",
        status: "failed",
        failure_code: "too_many_rows",
        row_count: null,
        size_bytes: null,
        created_at: t0,
        completed_at: t0,
        expires_at: null,
        total_count: 41,
      },
    ];
    for (const role of ["owner", "admin"] as const) {
      const r = await service.listOrganizationExports(actor(role), 1);
      expect(r).toMatchObject({ total: 41, hasNext: true });
      expect(r.items[0]).toMatchObject({
        requestedByName: "Ana Coordinator",
        failureCode: "too_many_rows",
      });
    }
    expect(calls[0].sql).toContain("app.org_report_exports($1::uuid, $2::integer, $3::integer)");
    expect(service.canSeeOrganizationExports("coordinator")).toBe(false);
  });

  it("unexpected values from the database are refused, not shown", () => {
    expect(() => service.toMyExportItem(myRow({ status: "hacked" }))).toThrow();
    expect(() => service.toMyExportItem(myRow({ failure_code: "Error: secret" }))).toThrow();
  });

  it("page numbers from the address: invalid -> 1, bounded", () => {
    expect(service.parseExportsPage(undefined)).toBe(1);
    expect(service.parseExportsPage("0")).toBe(1);
    expect(service.parseExportsPage("-2")).toBe(1);
    expect(service.parseExportsPage("abc")).toBe(1);
    expect(service.parseExportsPage("4")).toBe(4);
    expect(service.parseExportsPage("999999")).toBe(5001);
  });

  it("errors: unavailable -> 503, permission -> 403, anything else -> 500 (no details)", async () => {
    const unavailable = service.exportsErrorFor(
      Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
    );
    expect(unavailable).toBeInstanceOf(UnavailableError);
    expect(unavailable.message).toBe(service.EXPORTS_UNAVAILABLE);
    expect(
      service.exportsErrorFor(Object.assign(new Error("x"), { code: "42501" })),
    ).toBeInstanceOf(ForbiddenError);
    const other = service.exportsErrorFor(new Error("secret internals"));
    expect(other).toBeInstanceOf(InternalError);
    expect(other.message).not.toContain("secret");
    failWith = Object.assign(new Error("x"), { code: "57P01" });
    await expect(service.listMyExports(actor("coordinator"))).rejects.toBeInstanceOf(
      UnavailableError,
    );
  });
});

// ================================================================== screens
describe("My exports screen", () => {
  const item = (over: Record<string, unknown> = {}) => service.toMyExportItem(myRow(over));
  const render = (items: ReturnType<typeof item>[], over = {}) =>
    html(
      createElement(views.MyExportsScreen, {
        page: page(items, over),
        href: (p: number) => `/x?page=${p}`,
        downloadHref: (id: string) => `/org/acme/exports/${id}/download`,
      }),
    );

  it("a ready export: status text, details, and the download link (Stage 12.5)", () => {
    const out = render([item()]);
    expect(out).toContain("Learner progress (CSV)");
    expect(out).toContain(">Ready<");
    expect(out).toContain("1,234");
    expect(out).toContain(`href="/org/acme/exports/${E1}/download"`);
    expect(out).toMatch(/>Download CSV<span class="sr-only"> - Learner progress<\/span><\/a>/);
    expect(out).not.toContain("disabled");
    expect(out).toContain("kept for 7 days");
    expect(out).toContain("<caption");
  });

  it("no download control unless downloadable", () => {
    expect(render([item({ downloadable: false })])).not.toContain("/download");
    expect(render([item({ downloadable: false })])).toContain("Not available to you.");
    expect(render([item({ status: "expired", downloadable: false })])).toContain(
      "Expired - request a new export.",
    );
  });

  it("queued, running, retrying and failed are explained in plain words", () => {
    const queued = item({
      status: "queued",
      attempts: 0,
      started_at: null,
      completed_at: null,
      expires_at: null,
      row_count: null,
      size_bytes: null,
      downloadable: false,
    });
    expect(render([queued])).toContain("Waiting to start.");
    expect(render([queued])).toContain(">Queued<");
    const retry = item({
      ...queued,
      attempts: 1,
      next_attempt_at: new Date("2026-12-01T10:05:00Z"),
    });
    expect(render([retry])).toContain("Retrying (attempt 2 of 3)");
    expect(render([item({ ...queued, status: "running", attempts: 1, started_at: t0 })])).toContain(
      "In progress",
    );
    const failed = render([
      item({
        status: "failed",
        failure_code: "too_many_rows",
        completed_at: t0,
        expires_at: null,
        downloadable: false,
      }),
    ]);
    expect(failed).toContain(">Failed<");
    expect(failed).toContain("too many rows to export");
  });

  it("empty states", () => {
    expect(render([])).toContain("You have not requested any exports yet.");
    expect(render([], { page: 3 })).toContain("Go to the first page");
  });

  it("dark mode pairs and a horizontally scrollable table on small screens", () => {
    const out = render([item()]);
    // Muted text uses the theme variable, which has a light and a dark value.
    expect(out).toContain("text-[var(--ui-text-muted)]");
    expect(out).toMatch(/overflow-x-auto/);
  });

  it("the organization list: You, a name, or Former user; no download controls", () => {
    const row = (over: Record<string, unknown>) =>
      service.toOrgExportItem({
        export_id: E1 + over.n,
        requested_by_name: null,
        requested_by_me: false,
        scope: "organization",
        report_type: "cohorts",
        format: "csv",
        status: "ready",
        failure_code: null,
        row_count: 5,
        size_bytes: 100,
        created_at: t0,
        completed_at: t0,
        expires_at: t0,
        ...over,
      });
    const out = html(
      createElement(views.OrganizationExportsScreen, {
        page: page([
          row({ n: 1, requested_by_me: true, requested_by_name: "Me" }),
          row({ n: 2, requested_by_name: "Ana" }),
          row({ n: 3 }),
        ]),
        href: (p: number) => `/x?orgPage=${p}`,
      }),
    );
    expect(out).toContain(">You<");
    expect(out).toContain(">Ana<");
    expect(out).toContain("Former user");
    expect(out).not.toContain("/download");
    expect(
      html(createElement(views.OrganizationExportsScreen, { page: page([]), href: () => "/x" })),
    ).toContain("No exports have been requested in this organization.");
  });
});

// ================================================================== page
describe("the exports page", () => {
  it("is protected by reports:view (owner, admin, coordinator)", () => {
    expect(TRAINING_PAGE_PERMISSIONS.reportExports).toBe("reports:view");
  });

  it("shows an accessible loading state while it loads", () => {
    requireOrgPermission.mockReturnValue(new Promise(() => {})); // never resolves
    const out = html(
      createElement(ExportsPage as never, {
        params: Promise.resolve({ slug: "acme" }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(out).toContain('role="status"');
    expect(out).toContain("Loading exports");
  });
});
