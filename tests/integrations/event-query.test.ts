import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError, InternalError, NotFoundError, UnavailableError } from "@/server/errors";
import { EVENT_REASONS, eventReason } from "@/server/integrations/event-reasons";
import { getEvent, listEvents, parseEventQuery } from "@/server/integrations/events";
import { captureLogs, logger } from "@/server/log/logger";

/** Stage 13.6 Gate 2: filters, reasons and error mapping of the event service (no database). */
const db = vi.hoisted(() => ({ withDbContext: vi.fn() }));
vi.mock("@/server/db/context", () => db);

const DEFAULTS = {
  status: "all",
  integration: undefined,
  type: undefined,
  from: undefined,
  to: undefined,
  page: 1,
  pageSize: 25,
};
const ID = "6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30";

describe("parseEventQuery", () => {
  it("defaults; blank values count as not given", () => {
    expect(parseEventQuery({})).toEqual({ query: DEFAULTS, invalid: {} });
    expect(
      parseEventQuery({ status: "", integration: " ", type: "", from: "", page: "", pageSize: "" }),
    ).toEqual({ query: DEFAULTS, invalid: {} });
  });

  it("keeps valid values", () => {
    const raw = {
      status: "needs_attention",
      integration: ID,
      type: "ping",
      from: "2026-12-01",
      to: "2026-12-01",
      page: "3",
      pageSize: "100",
    };
    expect(parseEventQuery(raw)).toEqual({
      query: { ...raw, page: 3, pageSize: 100 },
      invalid: {},
    });
    for (const status of [
      "all",
      "pending",
      "processing",
      "retrying",
      "succeeded",
      "failed",
      "dead_lettered",
    ]) {
      expect(parseEventQuery({ status }).query.status).toBe(status);
    }
  });

  it.each([
    ["status", "broken", "Unknown status."],
    ["integration", "not-a-uuid", "Unknown integration."],
    ["type", "member.created", "Unknown event type."],
    ["from", "2026-02-30", "That date does not exist."],
    ["to", "01.12.2026", "Use a date like 2027-01-31."],
    ["page", "0", "The page must be 1 or more."],
    ["page", "1.5", "The page must be a whole number."],
    ["page", "1e999", "The page must be a whole number."],
    ["pageSize", "30", "The page size must be 25, 50 or 100."],
    ["pageSize", "100000", "The page size must be 25, 50 or 100."],
  ])("ignores and reports %s=%s; the other filters still apply", (field, value, message) => {
    const other = field === "status" ? { type: "ping" } : { status: "failed" };
    const { query, invalid } = parseEventQuery({ ...other, [field]: value });
    expect(invalid).toEqual({ [field]: message });
    expect(query).toEqual({ ...DEFAULTS, ...other });
  });

  it("a range that ends before it starts is dropped as a whole", () => {
    const r = parseEventQuery({ from: "2026-12-02", to: "2026-12-01", status: "failed" });
    expect(r.invalid).toEqual({ to: "The date range ends before it starts." });
    expect(r.query).toEqual({ ...DEFAULTS, status: "failed" });
  });

  it("a repeated parameter uses the first value; unknown ones (an organization) are ignored", () => {
    const { query, invalid } = parseEventQuery({
      status: ["failed", "pending"],
      organizationId: ID,
      org: "other",
      __proto__: { type: "ping" },
    });
    expect(query).toEqual({ ...DEFAULTS, status: "failed" });
    expect(invalid).toEqual({});
  });
});

describe("eventReason", () => {
  const GENERAL = "The event could not be processed.";

  it("every code the processor can store has its own entry", () => {
    const source = readFileSync("src/server/integrations/processor/classify.ts", "utf8");
    const codes = new Set([
      ...[...source.matchAll(/^\s+(\w+): "(?:retryable|permanent)"/gm)].map((m) => m[1]),
      ...[...source.matchAll(/^\s+"?\w{5}"?: "(\w+)",/gm)].map((m) => m[1]),
      ...[...source.matchAll(/return "(\w+)"/g)].map((m) => m[1]),
      ...[...source.matchAll(/code: "(\w+)"/g)].map((m) => m[1]),
      // Written by the database functions (0054, 0056).
      "lease_expired",
      "integration_archived",
    ]);
    expect(codes.size).toBeGreaterThanOrEqual(23); // cannot pass by finding nothing
    expect([...codes].filter((c) => !Object.hasOwn(EVENT_REASONS, c))).toEqual([]);
  });

  it("no code: null; an unknown code: the general text, never the code", () => {
    expect(eventReason(null)).toBeNull();
    expect(eventReason(undefined)).toBeNull();
    expect(eventReason("cohort_not_found")).toBe("The cohort was not found.");
    for (const code of ["something_new", "constructor", "toString", "__proto__"]) {
      expect(eventReason(code)).toBe(GENERAL);
    }
  });

  it("the texts are plain sentences without codes or technical words", () => {
    for (const text of Object.values(EVENT_REASONS)) {
      expect(text).toMatch(/^[A-Z][A-Za-z ,]+\.$/);
      expect(text).not.toMatch(/sql|database|lease|constraint|payload/i);
    }
  });
});

describe("errors of the service", () => {
  const caller = { user: { id: ID }, org: { id: ID } };
  const { query } = parseEventQuery({});
  const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });

  beforeEach(() => {
    db.withDbContext.mockReset();
  });

  it.each([
    ["no connection", pgError("ECONNREFUSED", "connect"), UnavailableError, /not available/],
    ["shutdown", pgError("57P01", "terminating"), UnavailableError, /not available/],
    ["too slow", pgError("57014", "canceling"), InternalError, /took too long/],
    ["privilege", pgError("42501", "permission denied"), ForbiddenError, /Only owners and admins/],
    ["anything else", new Error("boom SECRET-TEXT"), InternalError, /Something went wrong/],
  ])("%s", async (_name, cause, type, message) => {
    db.withDbContext.mockRejectedValue(cause);
    for (const call of [() => listEvents(caller, query), () => getEvent(caller, ID)]) {
      const { result, text } = await captureLogs(async () => {
        const error = await call().catch((e: unknown) => e);
        logger.error({ err: error }, "shown by the caller");
        return error as Error;
      });
      expect(result).toBeInstanceOf(type);
      expect(result.message).toMatch(message);
      expect(result.message).not.toContain("SECRET-TEXT");
      expect(text).not.toContain("SECRET-TEXT");
    }
  });

  it("uses one read-only snapshot and the caller's own organization", async () => {
    db.withDbContext.mockRejectedValue(new NotFoundError());
    await getEvent(caller, ID).catch(() => undefined);
    expect(db.withDbContext).toHaveBeenCalledExactlyOnceWith(
      { userId: ID, organizationId: ID },
      expect.any(Function),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });

  it.each([[[]], [[{ allowed: false }]], [[{ allowed: null }]]])(
    "reads nothing when the role check answers %j",
    async (rows) => {
      const execute = vi.fn().mockResolvedValue({ rows });
      const select = vi.fn();
      db.withDbContext.mockImplementation((_c: unknown, fn: (tx: unknown) => unknown) =>
        fn({ execute, select }),
      );
      await expect(listEvents(caller, query)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(getEvent(caller, "not-a-uuid")).rejects.toBeInstanceOf(ForbiddenError);
      expect(select).not.toHaveBeenCalled();
    },
  );
});
