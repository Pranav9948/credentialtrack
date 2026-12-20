/**
 * Stage 15 features that only work together with n8n (scheduled reports, outgoing webhooks):
 *
 *   AUTOMATION_FEATURES   "on": shown and usable | anything else (default: unset): OFF
 *
 * While OFF, the pages do not show them and every Server Action refuses before any permission or
 * database work, so a request built by hand cannot create schedules or endpoints either. Turn it
 * on only where n8n runs the schedules and sends the webhooks (Stage 15.11/15.12); before that,
 * saved schedules would never run and endpoints would never receive anything.
 */
type Env = Record<string, string | undefined>;

export const AUTOMATION_FEATURES_OFF_MESSAGE =
  "Scheduled reports and outgoing webhooks are not available yet.";

export function automationFeaturesEnabled(env: Env = process.env): boolean {
  return env.AUTOMATION_FEATURES?.trim() === "on";
}
