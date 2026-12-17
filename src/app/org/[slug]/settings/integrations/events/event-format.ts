import type {
  EventAttempt,
  EventAttemptOutcome,
  EventAuditEntry,
  EventDetail,
  EventListItem,
  EventQuery,
  EventStatusFilter,
} from "@/server/integrations/events";
import { formatTime } from "../format";

/** Display texts of the event pages (Stage 13.6 Gate 3). Pure: no database, no secrets. */
type Tone = "success" | "warning" | "neutral" | "info" | "danger";

export const EVENT_STATUS: Record<
  EventListItem["status"],
  { label: string; tone: Tone; meaning: string }
> = {
  pending: { label: "Waiting", tone: "info", meaning: "In the queue." },
  processing: { label: "Processing", tone: "info", meaning: "Being handled now." },
  retrying: {
    label: "Retrying",
    tone: "warning",
    meaning: "Failed for now. It is tried again automatically.",
  },
  succeeded: { label: "Succeeded", tone: "success", meaning: "Finished." },
  failed: {
    label: "Failed",
    tone: "danger",
    meaning: "Permanent error. It is not tried again automatically.",
  },
  dead_lettered: {
    label: "Gave up",
    tone: "danger",
    meaning: "All automatic attempts were used.",
  },
};

/** The choices of the status filter (a test checks the list is complete). */
export const STATUS_OPTIONS: { value: EventStatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "needs_attention", label: "Needs attention (Failed, Gave up)" },
  { value: "pending", label: EVENT_STATUS.pending.label },
  { value: "processing", label: EVENT_STATUS.processing.label },
  { value: "retrying", label: EVENT_STATUS.retrying.label },
  { value: "succeeded", label: EVENT_STATUS.succeeded.label },
  { value: "failed", label: EVENT_STATUS.failed.label },
  { value: "dead_lettered", label: EVENT_STATUS.dead_lettered.label },
];

const DEFAULT_PAGE_SIZE = 25;

export const eventsPath = (slug: string) =>
  `/org/${encodeURIComponent(slug)}/settings/integrations/events`;

/** Address of the list with these filters; default values are left out. */
export function eventsHref(slug: string, query: Partial<EventQuery> = {}): string {
  const params = new URLSearchParams();
  if (query.status && query.status !== "all") params.set("status", query.status);
  for (const key of ["integration", "type", "from", "to"] as const) {
    const value = query[key];
    if (value) params.set(key, value);
  }
  if (query.pageSize && query.pageSize !== DEFAULT_PAGE_SIZE) {
    params.set("pageSize", String(query.pageSize));
  }
  if (query.page && query.page > 1) params.set("page", String(query.page));
  const s = params.toString();
  return `${eventsPath(slug)}${s ? `?${s}` : ""}`;
}

/** Whether anything narrows the list (the page and the page size do not). */
export const hasEventFilters = (q: EventQuery) =>
  q.status !== "all" || Boolean(q.integration || q.type || q.from || q.to);

const countText = (n: number) => `${n.toLocaleString("en-GB")} event${n === 1 ? "" : "s"}`;

export function eventRangeText(d: {
  page: number;
  pageSize: number;
  total: number;
  limited: boolean;
  items: unknown[];
}): string {
  if (d.items.length === 0) return countText(d.total);
  const from = (d.page - 1) * d.pageSize + 1;
  const all = d.limited ? `the newest ${countText(d.total)}` : countText(d.total);
  return `Showing ${from}–${from + d.items.length - 1} of ${all}`;
}

export const shortId = (id: string) => id.slice(0, 8);

export function attemptsText(
  e: Pick<EventListItem, "attempts" | "maxAttempts" | "replayCount">,
): string {
  const base = `${e.attempts} of ${e.maxAttempts}`;
  return e.replayCount > 0 ? `${base}, replayed ${e.replayCount}×` : base;
}

/** Note for a waiting event that cannot move on because its integration is disabled. */
export function pausedText(e: Pick<EventListItem, "status" | "integration">): string | null {
  return (e.status === "pending" || e.status === "retrying") && e.integration.status === "disabled"
    ? "Paused: the integration is disabled."
    : null;
}

const MAX_REPLAYS = 100;

/**
 * What the page says about a replay (Stage 13.6 Gate 4). Only a help for the user, from what the
 * page already knows: PostgreSQL decides when the button is pressed.
 */
export function replayState(
  e: Pick<EventDetail, "status" | "replayCount" | "dataDeletedAt" | "integration">,
): { kind: "possible" | "queued" | "blocked"; text: string } {
  const blocked = (text: string) => ({ kind: "blocked" as const, text });
  switch (e.status) {
    case "pending":
    case "processing":
    case "retrying":
      return { kind: "queued", text: "This event is already being handled." };
    case "succeeded":
      return blocked("This event is finished and cannot be replayed.");
  }
  if (e.integration.status === "archived") {
    return blocked("The integration is archived, so this event cannot be replayed.");
  }
  if (e.dataDeletedAt) {
    return blocked("The details of this event were deleted, so it cannot be replayed.");
  }
  if (e.replayCount >= MAX_REPLAYS) {
    return blocked(
      `This event was already replayed ${MAX_REPLAYS} times and cannot be replayed again.`,
    );
  }
  if (e.integration.status === "disabled") {
    return blocked("The integration is disabled. Enable it to replay this event.");
  }
  return {
    kind: "possible",
    text: "Put this event back in the queue after the cause of the problem was fixed.",
  };
}

const OUTCOMES: Record<EventAttemptOutcome, { label: string; tone: Tone }> = {
  succeeded: { label: "Succeeded", tone: "success" },
  transient_error: { label: "Failed for now", tone: "warning" },
  permanent_error: { label: "Failed", tone: "danger" },
  lease_expired: { label: "Stopped unexpectedly", tone: "warning" },
};

export const outcomeOf = (a: Pick<EventAttempt, "outcome">): { label: string; tone: Tone } =>
  a.outcome ? OUTCOMES[a.outcome] : { label: "Running", tone: "info" };

/** The attempts grouped by delivery, in the order given (newest first). */
export function groupAttempts(history: EventAttempt[]) {
  const groups: { replayNo: number; title: string; attempts: EventAttempt[] }[] = [];
  for (const a of history) {
    const last = groups.at(-1);
    if (last?.replayNo === a.replayNo) {
      last.attempts.push(a);
    } else {
      const title = a.replayNo === 0 ? "Original" : `Replay ${a.replayNo}`;
      groups.push({ replayNo: a.replayNo, title, attempts: [a] });
    }
  }
  return groups;
}

const RESULTS = {
  created: "Enrollment created.",
  already_enrolled: "The learner was already enrolled. Nothing was changed.",
  pong: "Connection works.",
};

export const resultText = (result: EventDetail["result"]) => (result ? RESULTS[result] : null);

/** Text in place of a learner or cohort that cannot be named. */
export const missingName = (dataDeletedAt: Date | null) =>
  dataDeletedAt ? `Deleted on ${formatTime(dataDeletedAt)}` : "Not found in this organization";

export function auditText(a: EventAuditEntry): string {
  if (a.action === "dead_lettered") return "Gave up after the last automatic attempt (System)";
  const who =
    a.actor.kind === "member"
      ? a.actor.name || "(no name)"
      : a.actor.kind === "former_member"
        ? "a former member"
        : "System";
  const what = a.replayNo === null ? "Replay requested" : `Replay ${a.replayNo} requested`;
  // An API replay acts in the name of the member the integration acts for.
  return a.source === "api" ? `${what} through the API, acting as ${who}` : `${what} by ${who}`;
}
