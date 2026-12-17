import { DrizzleQueryError } from "drizzle-orm/errors";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withDbContext } from "@/server/db/context";
import { AppError } from "@/server/errors";
import { eventReplayLimiter, replayEvent } from "@/server/integrations/event-replay";
import { captureLogs } from "@/server/log/logger";

/** Stage 13.6 Gate 4: input checks, rate limit and messages of the replay service (T20). */
vi.mock("@/server/db/context", () => ({ withDbContext: vi.fn() }));

const CALLER = {
  user: { id: "00000000-0000-4000-8000-0000000000a2" },
  org: { id: "00000000-0000-4000-8000-000000001001" },
};
const ID = "6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30";
const SECRET = "SECRETMARK learner@x.example postgres://u:p@h/db";
const GENERAL = "Something went wrong. Please try again.";
const UNCONFIRMED =
  "We could not confirm whether the event was replayed. Check its status before you try again.";
const FORBIDDEN = "Only owners and admins can replay events.";
const INACTIVE =
  "The integration is disabled or archived. Only events of active integrations can be replayed.";

/** A database error as Drizzle throws it: the PostgreSQL error is the cause. */
const pgError = (code: string | undefined, message: string) =>
  new DrizzleQueryError("SELECT x", [SECRET], Object.assign(new Error(message), { code }));

const run = (input: { eventId?: unknown; shownReplayNo?: unknown } = {}) =>
  replayEvent(CALLER, { eventId: ID, shownReplayNo: 0, ...input } as never);
const failure = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  return { code: (error as AppError).code, message: (error as AppError).message };
};

/** Runs the callback against a fake transaction; `afterwards` is what COMMIT does. */
function fakeTransaction(
  row: unknown,
  afterwards: () => void = () => undefined,
  statements: unknown[] = [],
) {
  vi.mocked(withDbContext).mockImplementation(async (_ctx, fn) => {
    const execute = async (query: unknown) => {
      statements.push(query);
      return { rows: statements.length === 2 ? [row] : [{}] };
    };
    const result = await fn({ execute } as never);
    afterwards();
    return result;
  });
}

beforeEach(() => {
  vi.mocked(withDbContext).mockReset();
  eventReplayLimiter.reset();
});

describe("input", () => {
  it.each(["not-a-uuid", "", undefined, { id: ID }])(
    "event id %j: not found, without a database call",
    async (eventId) => {
      expect(await failure(run({ eventId }))).toEqual({
        code: "NOT_FOUND",
        message: "Event not found.",
      });
      expect(withDbContext).not.toHaveBeenCalled();
    },
  );

  it.each([-1, 101, 0.5, NaN, "0", null, undefined])(
    "replay number %j: refused, without a database call",
    async (shownReplayNo) => {
      expect(await failure(run({ shownReplayNo }))).toEqual({
        code: "VALIDATION_FAILED",
        message: "The request is invalid.",
      });
      expect(withDbContext).not.toHaveBeenCalled();
    },
  );
});

describe("the transaction", () => {
  it("is READ COMMITTED for the checked caller, with exactly two statements", async () => {
    const statements: unknown[] = [];
    fakeTransaction({ allowed: true, replay_no: 1 }, undefined, statements);
    await expect(run()).resolves.toBeUndefined();
    expect(statements).toHaveLength(2);
    expect(vi.mocked(withDbContext).mock.calls[0][0]).toEqual({
      userId: CALLER.user.id,
      organizationId: CALLER.org.id,
    });
    expect(vi.mocked(withDbContext).mock.calls[0][2]).toEqual({
      isolationLevel: "read committed",
      accessMode: "read write",
    });
  });

  it.each([
    ["access ended", { allowed: false, replay_no: 1 }, "FORBIDDEN", FORBIDDEN],
    ["access ended, event hidden", { allowed: false, replay_no: null }, "FORBIDDEN", FORBIDDEN],
    ["no answer", undefined, "FORBIDDEN", FORBIDDEN],
    [
      "replayed since",
      { allowed: true, replay_no: 2 },
      "CONFLICT",
      "This event was replayed after you opened the page. Check its current status first.",
    ],
  ])("%s: the callback throws, so nothing is committed", async (_name, row, code, message) => {
    const commit = vi.fn();
    fakeTransaction(row, commit);
    expect(await failure(run())).toEqual({ code, message });
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("messages", () => {
  it.each([
    ["P0002", "event_not_found", "NOT_FOUND", "Event not found."],
    [
      "23514",
      "event_not_replayable",
      "RULE_VIOLATION",
      "This event is already waiting or finished. The page shows its current status.",
    ],
    [
      "23514",
      "event_payload_purged",
      "RULE_VIOLATION",
      "The details of this event were deleted, so it cannot be replayed.",
    ],
    [
      "23514",
      "event_replay_limit",
      "RULE_VIOLATION",
      "This event was already replayed 100 times and cannot be replayed again.",
    ],
    ["42501", "integration_inactive", "RULE_VIOLATION", INACTIVE],
    ["42501", "integration_not_found", "RULE_VIOLATION", INACTIVE],
    ["42501", "organization_inactive", "FORBIDDEN", "This organization is suspended."],
    [
      "42501",
      "scope_not_allowed",
      "RULE_VIOLATION",
      "The integration no longer has the permission for this event.",
    ],
    [
      "42501",
      "event_type_not_allowed",
      "RULE_VIOLATION",
      "The integration no longer accepts this type of event.",
    ],
    [
      "42501",
      "acting_member_invalid",
      "RULE_VIOLATION",
      "The member this integration acts for no longer has access. Choose another member first.",
    ],
    ["42501", "You do not have permission to manage integrations", "FORBIDDEN", FORBIDDEN],
    ["42501", `permission denied ${SECRET}`, "FORBIDDEN", FORBIDDEN],
    [
      "57014",
      "canceling statement due to statement timeout",
      "CONFLICT",
      "The event is being changed right now. Nothing was replayed. Please try again.",
    ],
    [
      "40P01",
      "deadlock detected",
      "CONFLICT",
      "The data was changed at the same time by someone else. Please try again.",
    ],
    ["22023", "unknown_event_type", "INTERNAL", GENERAL],
    ["XX000", "replay_mismatch", "INTERNAL", GENERAL],
    // A known word with another SQLSTATE, similar words and inherited names are not known.
    ["XX000", "event_not_found", "INTERNAL", GENERAL],
    ["23514", "event_not_replayable ", "INTERNAL", GENERAL],
    ["23514", "constructor", "INTERNAL", GENERAL],
    ["23514", SECRET, "INTERNAL", GENERAL],
    ["57P01", "terminating connection", "UNAVAILABLE", UNCONFIRMED],
    [undefined, "Connection terminated unexpectedly", "UNAVAILABLE", UNCONFIRMED],
    [
      undefined,
      "Client has encountered a connection error and is not queryable",
      "UNAVAILABLE",
      UNCONFIRMED,
    ],
    ["ECONNRESET", "read ECONNRESET", "UNAVAILABLE", UNCONFIRMED],
    [undefined, SECRET, "INTERNAL", GENERAL],
  ])("%s %s", async (sqlstate, text, code, message) => {
    vi.mocked(withDbContext).mockRejectedValue(pgError(sqlstate, text));
    const { result, text: logged } = await captureLogs(() => failure(run()));
    expect(result).toEqual({ code, message });
    expect(`${JSON.stringify(result)} ${logged}`).not.toMatch(/SECRETMARK|learner@|postgres:/);
  });

  it.each([
    pgError(undefined, "Client has encountered a connection error and is not queryable"),
    pgError("57014", "canceling statement due to statement timeout"),
    pgError("XX000", SECRET),
    new Error(SECRET),
  ])("any failure of COMMIT itself: the outcome is unknown (%#)", async (error) => {
    fakeTransaction({ allowed: true, replay_no: 1 }, () => {
      throw error;
    });
    expect(await failure(run())).toEqual({ code: "UNAVAILABLE", message: UNCONFIRMED });
  });
});

describe("rate limit", () => {
  it("30 per user in 10 minutes; refused attempts count, other users are not affected", async () => {
    vi.mocked(withDbContext).mockRejectedValue(pgError("23514", "event_not_replayable"));
    for (let i = 0; i < 30; i++) expect((await failure(run())).code).toBe("RULE_VIOLATION");
    expect(await failure(run())).toEqual({
      code: "RATE_LIMITED",
      message: "Too many replays in a short time. Please wait a few minutes.",
    });
    expect(withDbContext).toHaveBeenCalledTimes(30);
    const other = replayEvent(
      { ...CALLER, user: { id: "00000000-0000-4000-8000-0000000000a3" } },
      { eventId: ID, shownReplayNo: 0 },
    );
    expect((await failure(other)).code).toBe("RULE_VIOLATION");
  });
});
