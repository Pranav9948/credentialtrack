import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import { evaluateOrgAccess } from "@/server/authz/org-access";
import { withDbContext } from "@/server/db/context";
import { captureLogs } from "@/server/log/logger";
import { TEST_USER, makeRequest, makeSession, sessionCookie } from "../helpers";

/**
 * Stage 12.4: the report API route handlers without a database - the organization decision and
 * the database are replaced, everything else (apiRoute, validation, the Stage 12.3 loaders,
 * error mapping, logging) is real. Covers the error paths that are hard to produce with a real
 * database: database unavailable (503) at the organization check and in the loader, unexpected
 * database errors (safe 500), and that refused or invalid requests never reach the database.
 * tests/db/reports-api.test.ts covers the real database.
 */
vi.mock("@/server/authz/org-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/authz/org-access")>()),
  evaluateOrgAccess: vi.fn(),
}));
vi.mock("@/server/db/context", () => ({ withDbContext: vi.fn() }));

type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
const routes: Record<string, Handler> = {
  completion: (await import("@/app/api/v1/orgs/[slug]/reports/completion/route")).GET,
  cohorts: (await import("@/app/api/v1/orgs/[slug]/reports/cohorts/route")).GET,
  learners: (await import("@/app/api/v1/orgs/[slug]/reports/learners/route")).GET,
  hours: (await import("@/app/api/v1/orgs/[slug]/reports/hours/route")).GET,
  certificates: (await import("@/app/api/v1/orgs/[slug]/reports/certificates/route")).GET,
  myReport: (await import("@/app/api/v1/orgs/[slug]/my/report/route")).GET,
};
const STAFF_ROUTES = ["completion", "cohorts", "learners", "hours", "certificates"] as const;

const DB_USER = "7c4be3d0-1a6d-4711-a727-3ea786e26c28";
const ORG = { id: "a1f0c3d2-0000-4000-8000-000000000001", slug: "northwind", name: "Northwind" };
const ok = (role: string) =>
  ({
    status: "ok",
    user: { id: DB_USER, sub: TEST_USER.sub, email: TEST_USER.email, name: TEST_USER.name },
    org: ORG,
    role,
  }) as Awaited<ReturnType<typeof evaluateOrgAccess>>;

async function call(route: string, query = "", signedIn = true) {
  const cookies = signedIn
    ? await sessionCookie(makeSession({ user: { ...TEST_USER, dbUserId: DB_USER } }))
    : undefined;
  const res = await routes[route](makeRequest(`/api/v1/orgs/northwind/x${query}`, { cookies }), {
    params: Promise.resolve({ slug: "northwind" }),
  });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}

/** The database answers with these rows (one transaction per loader call). */
function answer(rows: Record<string, unknown>[]) {
  vi.mocked(withDbContext).mockImplementation(
    async (_ctx, work) =>
      (work as (tx: unknown) => unknown)({ execute: async () => ({ rows }) }) as never,
  );
}
const pgError = (code: string, message: string) =>
  Object.assign(new Error(message), { code, severity: "ERROR" });
const SECRET_SQL =
  'relation "app.report_learners" failed: SELECT * FROM postgres://ct:pw@db:5432/x WHERE secret';

beforeEach(() => {
  vi.mocked(evaluateOrgAccess).mockReset();
  vi.mocked(withDbContext).mockReset();
  vi.mocked(evaluateOrgAccess).mockResolvedValue(ok("coordinator"));
  answer([]);
});

describe("report API: authentication and permission gate", () => {
  it.each(Object.keys(routes))("%s: not signed in -> 401, nothing loaded", async (route) => {
    const r = await call(route, "", false);
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("UNAUTHENTICATED");
    expect(evaluateOrgAccess).not.toHaveBeenCalled();
    expect(withDbContext).not.toHaveBeenCalled();
  });

  it.each(STAFF_ROUTES)("%s: requires reports:view; refusal loads nothing", async (route) => {
    await call(route);
    expect(vi.mocked(evaluateOrgAccess).mock.calls[0]?.[1]).toBe("northwind");
    expect(vi.mocked(evaluateOrgAccess).mock.calls[0]?.[2]).toBe("reports:view");
    vi.mocked(withDbContext).mockClear();
    vi.mocked(evaluateOrgAccess).mockResolvedValue({ status: "forbidden" });
    const r = await call(route);
    expect(r.status).toBe(403);
    expect(r.body.data).toBeUndefined();
    expect(withDbContext).not.toHaveBeenCalled();
    vi.mocked(evaluateOrgAccess).mockResolvedValue({ status: "not-found" });
    const nf = await call(route);
    expect(nf.status).toBe(404);
    expect(nf.body.error.message).toBe("Organization not found.");
    expect(withDbContext).not.toHaveBeenCalled();
  });

  it("my/report requires records:view-own", async () => {
    vi.mocked(evaluateOrgAccess).mockResolvedValue(ok("learner"));
    expect((await call("myReport")).status).toBe(200);
    expect(vi.mocked(evaluateOrgAccess).mock.calls[0]?.[2]).toBe("records:view-own");
  });

  it("the loader checks the role again (a staff route never runs for a learner role)", async () => {
    vi.mocked(evaluateOrgAccess).mockResolvedValue(ok("learner"));
    const r = await call("learners");
    expect(r.status).toBe(403);
    expect(withDbContext).not.toHaveBeenCalled();
  });
});

describe("report API: validation never reaches the database", () => {
  it.each([
    ["completion", "?program=not-a-uuid"],
    ["completion", "?cohort=123"],
    ["cohorts", "?cohortStatus=archived"],
    ["cohorts", "?sort=start_up"],
    ["learners", "?eligibility=maybe"],
    ["learners", "?sort=learner_desc"], // a direction the report does not offer
    ["learners", "?sort=name;DROP TABLE users"],
    ["learners", "?page=0"],
    ["learners", "?page=abc"],
    ["learners", "?pageSize=101"],
    ["learners", "?page=5000&pageSize=100"], // offset beyond 100,000
    ["learners", `?learner=${"x".repeat(101)}`],
    ["learners", "?program=a&program=b"], // repeated parameter
    ["hours", "?view=weekly"],
    ["hours", "?category=gardening"],
    ["hours", "?status=approved"], // entries-only filter with the summary view
    ["hours", "?view=entries&status=pending"],
    ["hours", "?view=entries&submittedFrom=2026-02-30"],
    ["hours", "?view=entries&approvedFrom=2026-05-02&approvedTo=2026-05-01"],
    ["hours", "?view=entries&submittedFrom=2016-03-15&submittedTo=2026-03-16"],
    ["certificates", "?status=almost"],
    ["certificates", "?cohort=a1f0c3d2-0000-4000-8000-000000000009"], // no cohort filter
    ["certificates", "?issuedFrom=31-01-2026"],
    ["certificates", "?expiresFrom=2016-03-15&expiresTo=2026-03-16"],
    ["certificates", `?number=${"x".repeat(41)}`],
    ["learners", "?orgId=a1f0c3d2-0000-4000-8000-000000000002"], // ids are never taken from the client
    ["learners", "?role=owner"],
    ["learners", `?userId=${DB_USER}`],
    ["myReport", "?learner=someone"],
    ["myReport", `?userId=${DB_USER}`],
  ])("%s%s -> 400, database not called", async (route, query) => {
    if (route === "myReport") vi.mocked(evaluateOrgAccess).mockResolvedValue(ok("learner"));
    const r = await call(route, query);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("VALIDATION_FAILED");
    expect(Object.keys(r.body.error.fieldErrors ?? {}).length).toBeGreaterThan(0);
    expect(withDbContext).not.toHaveBeenCalled();
    // The rejected value is never echoed back.
    expect(r.text).not.toContain("DROP TABLE");
  });

  it("date-range errors name the problem", async () => {
    const wide = await call("certificates", "?issuedFrom=2016-03-15&issuedTo=2026-03-16");
    expect(wide.body.error.fieldErrors).toEqual({
      issuedTo: "The issue date range can be at most 10 years.",
    });
    const back = await call("hours", "?view=entries&approvedFrom=2026-05-02&approvedTo=2026-05-01");
    expect(back.body.error.fieldErrors).toEqual({
      approvedTo: "The approval date range ends before it starts.",
    });
    const view = await call("hours", "?view=weekly");
    expect(view.body.error.fieldErrors).toEqual({ view: "Unknown view. Use summary or entries." });
  });

  it("exactly 10 years, and every default, reach the loader", async () => {
    expect((await call("certificates", "?issuedFrom=2016-03-15&issuedTo=2026-03-15")).status).toBe(
      200,
    );
    expect(
      (await call("hours", "?view=entries&submittedFrom=2016-02-29&submittedTo=2026-02-28")).status,
    ).toBe(200);
    for (const route of STAFF_ROUTES) {
      if (route === "completion") continue; // needs its summary row (below)
      expect((await call(route)).status, route).toBe(200);
    }
  });
});

describe("report API: responses", () => {
  it("paged: data + meta with the database total (not the page length)", async () => {
    answer(
      Array.from({ length: 25 }, (_, i) => ({
        cohort_id: `c${i}`,
        cohort_name: "K",
        cohort_status: "active",
        start_date: "2026-01-31",
        end_date: null,
        program_id: ORG.id,
        program_name: "P",
        total_count: 120,
      })),
    );
    const r = await call("cohorts", "?page=2");
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(25);
    expect(r.body.data[0].startDate).toBe("2026-01-31");
    expect(r.body.meta).toEqual({
      page: 2,
      pageSize: 25,
      total: 120,
      totalPages: 5,
      hasNext: true,
      hasPrevious: true,
    });
  });

  it("empty result: total 0, no pages", async () => {
    const r = await call("learners");
    expect(r.body).toEqual({
      data: [],
      meta: { page: 1, pageSize: 25, total: 0, totalPages: 0, hasNext: false, hasPrevious: false },
    });
  });

  it("hours: the view is in meta", async () => {
    expect((await call("hours")).body.meta.view).toBe("summary");
    expect((await call("hours", "?view=entries")).body.meta.view).toBe("entries");
  });

  it("completion: not paged, one object", async () => {
    answer([
      { row_kind: "summary", organization_name: "Northwind", total_enrollments: 2 },
      { row_kind: "program", program_id: ORG.id, program_name: "P", total_enrollments: 2 },
    ]);
    const r = await call("completion");
    expect(r.status).toBe(200);
    expect(r.body.meta).toBeUndefined();
    expect(r.body.data).toMatchObject({
      organizationName: "Northwind",
      summary: { totalEnrollments: 2 },
      programs: [{ programName: "P", totalEnrollments: 2 }],
    });
  });

  it("responses are never cached", async () => {
    const res = await routes.cohorts(
      makeRequest("/x", {
        cookies: await sessionCookie(makeSession({ user: { ...TEST_USER, dbUserId: DB_USER } })),
      }),
      { params: Promise.resolve({ slug: "northwind" }) },
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("report API: database failures", () => {
  const unavailable = [
    Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { code: "ECONNREFUSED" }),
    pgError("57P01", "terminating connection due to administrator command"),
    pgError("53300", "sorry, too many clients already"),
    new Error("Connection terminated unexpectedly"),
  ];

  it.each(Object.keys(routes))(
    "%s: database unavailable in the loader -> 503, no details",
    async (route) => {
      if (route === "myReport") vi.mocked(evaluateOrgAccess).mockResolvedValue(ok("learner"));
      for (const error of unavailable) {
        vi.mocked(withDbContext).mockRejectedValue(error);
        const r = await call(route);
        expect(r.status, error.message).toBe(503);
        expect(r.body.error.code).toBe("UNAVAILABLE");
        expect(r.body.error.message).toBe(
          "Reports are temporarily unavailable. Please try again in a moment.",
        );
        expect(r.text).not.toMatch(/ECONNREFUSED|10\.0\.0\.5|5432|terminat|clients/);
      }
    },
  );

  it.each(Object.keys(routes))(
    "%s: database unavailable during the organization check -> 503",
    async (route) => {
      vi.mocked(evaluateOrgAccess).mockRejectedValue(unavailable[0]);
      const r = await call(route);
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe("UNAVAILABLE");
      expect(r.text).not.toContain("ECONNREFUSED");
      expect(withDbContext).not.toHaveBeenCalled();
    },
  );

  it.each(Object.keys(routes))(
    "%s: unexpected database error -> safe 500 (no SQL, names, URLs or stack)",
    async (route) => {
      if (route === "myReport") vi.mocked(evaluateOrgAccess).mockResolvedValue(ok("learner"));
      for (const error of [pgError("XX000", SECRET_SQL), new TypeError(SECRET_SQL)]) {
        vi.mocked(withDbContext).mockRejectedValue(error);
        const r = await call(route);
        expect(r.status).toBe(500);
        expect(r.body.error.code).toBe("INTERNAL");
        for (const leak of ["SELECT", "app.report", "postgres://", "secret", "pw@", "at ", ".ts"]) {
          expect(r.text).not.toContain(leak);
        }
      }
    },
  );

  it("the error code goes to the log; raw database text and report data never do", async () => {
    vi.mocked(withDbContext).mockRejectedValue(pgError("XX000", "boom detail"));
    const { lines } = await captureLogs(() => call("learners", "?learner=Ava%20Private"));
    const failed = lines.find((l) => l.msg === "API request failed");
    expect(failed).toMatchObject({
      level: "error",
      status: 500,
      route: "/api/v1/orgs/[slug]/reports/learners",
    });
    // The existing log redaction keeps the database error code, never the raw database text.
    expect(failed?.err).toMatchObject({ dbCode: "XX000" });
    expect(JSON.stringify(failed)).not.toContain("boom detail");
    // Query values (search text) are never logged.
    expect(JSON.stringify(lines)).not.toContain("Ava Private");
  });

  it("a refusal by the database itself (42501) -> 403", async () => {
    vi.mocked(withDbContext).mockRejectedValue(pgError("42501", "permission denied"));
    const r = await call("learners");
    expect(r.status).toBe(403);
    expect(r.text).not.toContain("permission denied");
  });
});
