/**
 * Scope and event-type choices shown in the integration forms (Stage 13.2). Kept here (not
 * imported from the database schema) so client components do not pull in server code; a test
 * checks that these lists match INTEGRATION_SCOPES / INTEGRATION_EVENT_TYPES exactly.
 */
export const SCOPE_OPTIONS = [
  { value: "events.read", label: "Read event status", hint: "See the status of webhooks it sent." },
  { value: "events.replay", label: "Replay events", hint: "Ask for a failed event to be retried." },
  { value: "members.read", label: "Read members", hint: "List the organization's members." },
  { value: "enrollments.read", label: "Read enrollments", hint: "List cohort enrollments." },
  {
    value: "enrollments.write",
    label: "Request enrollments",
    hint: "Ask for members to be enrolled in cohorts.",
  },
  { value: "certificates.read", label: "Read certificates", hint: "List issued certificates." },
] as const;

export const EVENT_OPTIONS = [
  { value: "ping", label: "ping", hint: "A test event; changes nothing." },
  {
    value: "enrollment.requested",
    label: "enrollment.requested",
    hint: "Ask for a member to be enrolled in a cohort (needs Request enrollments).",
  },
] as const;
