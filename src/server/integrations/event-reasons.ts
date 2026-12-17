/**
 * Stage 13.6 Gate 2 - plain-language reasons for the error codes stored on events and attempts.
 *
 * The processor stores codes only (processor/classify.ts, drizzle/0054 and 0056), never messages.
 * This fixed list is the only way a code becomes text. The code itself is never returned to a
 * page, so an unknown or unexpected code gives the general text and nothing else.
 */
const GENERAL = "The event could not be processed.";
const INVALID_DATA = "The event data was not valid.";
const TEMPORARY = "A temporary technical problem stopped the processing.";

export const EVENT_REASONS: Readonly<Record<string, string>> = {
  cohort_not_found: "The cohort was not found.",
  learner_not_found: "The learner was not found, or is not an active learner.",
  business_rule: "A training rule did not allow this, for example because the cohort is closed.",
  invalid_payload: INVALID_DATA,
  invalid_input: INVALID_DATA,
  data_invalid: INVALID_DATA,
  scope_not_allowed: "The integration does not have the permission for this event.",
  event_type_not_allowed: "The integration does not accept this type of event.",
  integration_inactive: "The integration was not active.",
  integration_not_found: "The integration was not active.",
  integration_archived: "The integration was archived.",
  organization_inactive: "The organization was not active.",
  acting_member_invalid: "The member this integration acts for no longer has access.",
  lease_expired: "Processing stopped unexpectedly.",
  db_serialization: TEMPORARY,
  db_deadlock: TEMPORARY,
  db_conflict: TEMPORARY,
  db_unavailable: TEMPORARY,
  lock_timeout: TEMPORARY,
  statement_timeout: TEMPORARY,
  internal: GENERAL,
  unknown_event_type: GENERAL,
  wrong_handler: GENERAL,
};

/** The text for a stored code; null when there is no code. */
export function eventReason(code: string | null | undefined): string | null {
  if (!code) return null;
  return Object.hasOwn(EVENT_REASONS, code) ? EVENT_REASONS[code] : GENERAL;
}
