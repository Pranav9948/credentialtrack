import "server-only";
import { createHash } from "node:crypto";
import type { RateBucket } from "../integrations/edge/store";

/**
 * The Automation API's routes (Stage 15.4, design Section 6). ONE table behind the authorizer
 * (route key -> scope), the automation service and the API Gateway routes. Explicit routes
 * only: no default route, no catch-all.
 *
 * Only the ONE configured automation client (n8n, Cognito client credentials) may call these
 * routes; the authorizer refuses every other client here, and refuses the automation client on
 * the integration routes (/v1/*).
 */
export const AUTOMATION_SCOPES = ["automation.jobs", "automation.webhooks"] as const;
export type AutomationScope = (typeof AUTOMATION_SCOPES)[number];

export interface AutomationRoute {
  /** The scope this route needs; null: either automation scope (health). */
  scope: AutomationScope | null;
  /** Its own DynamoDB rate counter (edge/store.ts); one per route. */
  bucket: RateBucket;
  /** Edge unavailable: writes are refused (503), the health read is allowed (Stage 13 R3). */
  outage: "deny" | "allow";
}

export const AUTOMATION_ROUTES = {
  "GET /automation/v1/health": { scope: null, bucket: "ah", outage: "allow" },
  "POST /automation/v1/jobs/{job}/run": { scope: "automation.jobs", bucket: "aj", outage: "deny" },
  "POST /automation/v1/webhook-deliveries/claim": {
    scope: "automation.webhooks",
    bucket: "ac",
    outage: "deny",
  },
  "POST /automation/v1/webhook-deliveries/{deliveryId}/result": {
    scope: "automation.webhooks",
    bucket: "ar",
    outage: "deny",
  },
  "POST /automation/v1/workflow-errors": {
    scope: "automation.jobs",
    bucket: "ae",
    outage: "deny",
  },
} as const satisfies Record<string, AutomationRoute>;

export type AutomationRouteKey = keyof typeof AUTOMATION_ROUTES;

export function isAutomationRouteKey(value: unknown): value is AutomationRouteKey {
  return typeof value === "string" && Object.hasOwn(AUTOMATION_ROUTES, value);
}

/** Requests per minute for the automation client, per route (design 6: e.g. 60 job runs). */
export const DEFAULT_AUTOMATION_RATE_LIMITS: Record<AutomationRouteKey, number> = {
  "GET /automation/v1/health": 60,
  "POST /automation/v1/jobs/{job}/run": 60,
  "POST /automation/v1/webhook-deliveries/claim": 120,
  // A claim returns up to 10 deliveries; each gets one result.
  "POST /automation/v1/webhook-deliveries/{deliveryId}/result": 1200,
  "POST /automation/v1/workflow-errors": 60,
};

/**
 * The jobs n8n may start, each mapped to ONE database function (fixed text, never built from
 * input). `notification-emails` runs only while the e-mail gate is open.
 */
export const AUTOMATION_JOBS = {
  "certificate-reminders": "app.create_due_reminders",
  "certificate-expiry-flags": "app.flag_certificate_expiry",
  "overdue-training": "app.automation_create_overdue_notices",
  "scheduled-reports": "app.automation_queue_scheduled_reports",
  "report-notices": "app.automation_notify_scheduled_reports",
  "webhook-time-events": "app.automation_emit_time_events",
  "notification-emails": "app.automation_queue_notification_emails",
  "retention-cleanup": "app.automation_retention_cleanup",
} as const;

export type AutomationJob = keyof typeof AUTOMATION_JOBS;

/** The job name stored in automation_job_runs (its CHECK uses snake_case names). */
export const dbJobName = (job: AutomationJob) => job.replace(/-/g, "_");

export function isAutomationJob(value: unknown): value is AutomationJob {
  return typeof value === "string" && Object.hasOwn(AUTOMATION_JOBS, value);
}

/**
 * The rate-counter subject of the automation client: a uuid derived from its client id, so the
 * Stage 13 key format (`RL#<uuid>#<bucket>#<minute>`) and its IAM condition (`RL#*`) still hold.
 * Integration ids are random v4 uuids; this one is version 8, so the two never meet.
 */
export function automationRateSubject(clientId: string): string {
  const hex = createHash("sha256").update(`credentialtrack-automation:${clientId}`).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}
