import "server-only";
import { z } from "zod";
import { logger } from "@/server/log/logger";
import { safeErrorInfo } from "../integrations/api/errors";
import { EDGE_OUTAGE_RETRY_AFTER_SECONDS } from "../integrations/edge/policy";
import { EdgeUnavailableError, type EdgeStore } from "../integrations/edge/store";
import type { KmsDecryptor } from "../integrations/kms";
import type { HeaderReader } from "../integrations/webhooks/signature";
import { signDelivery, type SignedDelivery } from "./deliveries";
import {
  checkedOutcome,
  isValidRecipient,
  renderNotificationEmail,
  type EmailOutcome,
  type EmailSender,
} from "./email";
import {
  AUTOMATION_ROUTES,
  DEFAULT_AUTOMATION_RATE_LIMITS,
  automationRateSubject,
  isAutomationJob,
  isAutomationRouteKey,
  type AutomationJob,
  type AutomationRouteKey,
} from "./routes";
import { AutomationCommitUnknownError, type AutomationStore, type JobBatch } from "./store";

/**
 * The Automation API (Stage 15.4, design Section 6). Framework-free; in AWS it runs in the
 * Automation API Lambda behind API Gateway and the token authorizer.
 *
 * Order: route -> caller (from the authorizer only) -> the ONE automation client -> token expiry
 * -> scope -> rate limit (DynamoDB, per route; outage: writes 503) -> validation -> database.
 *
 * Answers are codes only - never the request body, SQL or internal messages - and so are logs
 * (route, status, duration, job, counts, delivery id).
 */
export const MAX_BODY_BYTES = 4 * 1024;
export const IDEMPOTENCY_KEY = /^[A-Za-z0-9:._-]{8,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DEFAULT_BATCH_SIZE = 500;
/** Some database functions accept smaller batches (scheduled reports: at most 100). */
const MAX_BATCH: Partial<Record<AutomationJob, number>> = { "scheduled-reports": 100 };
/** E-mails claimed per call, and the time the e-mail job may spend sending (Lambda: 30 s). */
const EMAIL_CLAIM_LIMIT = 10;
export const EMAIL_SEND_BUDGET_MS = 15_000;
/** One send may take this long; after it the outcome is unclear ("unknown", never resent). */
export const EMAIL_SEND_TIMEOUT_MS = 5_000;
export const DELIVERY_ERROR_CODES = [
  "timeout",
  "network_error",
  "dns_error",
  "tls_error",
  "connection_refused",
  "response_too_large",
  "address_refused",
] as const;

const CATALOGUE = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  busy: 409,
  superseded: 409,
  claim_lost: 409,
  idempotency_key_reused: 409,
  rate_limited: 429,
  unavailable: 503,
} as const;
export type AutomationErrorCode = keyof typeof CATALOGUE;

export class AutomationProblem extends Error {
  readonly status: number;
  constructor(
    readonly code: AutomationErrorCode,
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = "AutomationProblem";
    this.status = CATALOGUE[code];
  }
}

export interface AutomationRequest {
  /** The matched route of API Gateway, e.g. "POST /automation/v1/jobs/{job}/run". */
  routeKey: string;
  pathParameters: Record<string, string | undefined>;
  headers: HeaderReader;
  rawBody: Uint8Array;
  /** The authorizer's result. NEVER taken from headers. `expiresAt`: seconds since 1970. */
  caller: { clientId: string; scopes: string[]; expiresAt: number } | null;
  requestId: string;
}

export interface AutomationResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface AutomationServiceDeps {
  store: AutomationStore;
  /** Rate limits. Required: there is no "no limit" mode. */
  edge: EdgeStore;
  /** The Cognito app client id of the automation client (checked again after the authorizer). */
  automationClientId: string;
  limits?: Partial<Record<AutomationRouteKey, number>>;
  /** Opens outgoing webhook secrets; null: delivery claims answer 503 (nothing is claimed). */
  kms: KmsDecryptor | null;
  /** The e-mail gate: null = closed (the notification-emails job does not exist). */
  email: { sender: EmailSender; appUrl: string } | null;
  now?: () => number;
}

// ---------------------------------------------------------------------------- validation
const runBody = z.strictObject({ batchSize: z.int().min(1).max(1000).optional() });
const claimBody = z.strictObject({ limit: z.int().min(1).max(10).optional() });
const resultBody = z
  .strictObject({
    claimToken: z.string().regex(UUID),
    httpStatus: z.int().min(100).max(599).optional(),
    errorCode: z.enum(DELIVERY_ERROR_CODES).optional(),
    durationMs: z.int().min(0).max(600_000),
  })
  .refine((b) => (b.httpStatus === undefined) !== (b.errorCode === undefined));
const workflowErrorBody = z.strictObject({
  workflow: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/),
  errorCode: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
});

function parseBody<S extends z.ZodType>(
  schema: S,
  request: AutomationRequest,
  options: { optional: boolean },
): z.output<S> {
  if (request.rawBody.byteLength > MAX_BODY_BYTES) throw new AutomationProblem("invalid_request");
  let input: unknown = {};
  if (request.rawBody.byteLength > 0 || !options.optional) {
    const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") throw new AutomationProblem("invalid_request");
    try {
      input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(request.rawBody));
    } catch {
      throw new AutomationProblem("invalid_request");
    }
  }
  const result = schema.safeParse(input);
  if (!result.success) throw new AutomationProblem("invalid_request");
  return result.data;
}

/** Database errors -> codes. Only our own exception words are recognised; the rest: 503. */
function problemFromDatabase(error: unknown): AutomationProblem {
  if (error instanceof AutomationProblem) return error;
  if (error instanceof AutomationCommitUnknownError) return new AutomationProblem("unavailable", 5);
  const e = error as { code?: unknown; message?: unknown } | null;
  if (e?.code === "22023" && e.message === "idempotency_key_reused") {
    return new AutomationProblem("idempotency_key_reused");
  }
  if (e?.code === "P0002" && e.message === "claim_lost") return new AutomationProblem("claim_lost");
  if (e?.code === "22023") return new AutomationProblem("invalid_request");
  return new AutomationProblem("unavailable", 5);
}

// ---------------------------------------------------------------------------- the service
export type AutomationService = ReturnType<typeof createAutomationService>;

export function createAutomationService(deps: AutomationServiceDeps) {
  const now = deps.now ?? Date.now;
  const log = logger.child({ component: "automation-api" });
  if (!/^[A-Za-z0-9_+]{1,128}$/.test(deps.automationClientId)) {
    throw new TypeError("automationClientId is not a Cognito client id");
  }
  const limits = { ...DEFAULT_AUTOMATION_RATE_LIMITS, ...deps.limits };

  async function checkRate(routeKey: AutomationRouteKey, clientId: string): Promise<void> {
    const route = AUTOMATION_ROUTES[routeKey];
    let hit;
    try {
      hit = await deps.edge.hitRateLimit({
        integrationId: automationRateSubject(clientId),
        bucket: route.bucket,
        limit: limits[routeKey],
        nowMs: now(),
      });
    } catch (error) {
      if (error instanceof TypeError) throw error; // a programming error, never "allow"
      const code = error instanceof EdgeUnavailableError ? error.code : "unavailable";
      if (route.outage === "deny") {
        log.warn({ route: routeKey, edge: code }, "Edge unavailable: automation request refused");
        throw new AutomationProblem("unavailable", EDGE_OUTAGE_RETRY_AFTER_SECONDS);
      }
      log.warn({ route: routeKey, edge: code }, "Edge unavailable: request not counted");
      return;
    }
    if (!hit.allowed) throw new AutomationProblem("rate_limited", hit.retryAfterSeconds);
  }

  // -------------------------------------------------------------------------- jobs
  /**
   * One claimed e-mail -> one outcome. Nothing is ever called "sent" without the provider's
   * message id. Not sent at all (invalid address, template problem): permanent. Not attempted
   * because the time budget is used up: retryable (it was definitely not sent; the next run
   * takes it). Adapter error, timeout or an answer we cannot read: unknown (never resent).
   * Logs: never the address, the subject or the text.
   */
  async function sendOne(
    email: NonNullable<AutomationServiceDeps["email"]>,
    e: Awaited<ReturnType<AutomationStore["claimEmails"]>>[number],
    stopAt: number,
  ): Promise<EmailOutcome> {
    if (!isValidRecipient(e.recipientEmail)) {
      return { outcome: "permanent", errorCode: "invalid_recipient" };
    }
    let message;
    try {
      message = renderNotificationEmail({
        template: e.template,
        kind: e.notificationKind,
        to: e.recipientEmail,
        organizationSlug: e.organizationSlug,
        appUrl: email.appUrl,
      });
    } catch {
      return { outcome: "permanent", errorCode: "template_error" }; // nothing was sent
    }
    if (now() >= stopAt) return { outcome: "retryable", errorCode: "send_budget_exhausted" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<EmailOutcome>((resolve) => {
      timer = setTimeout(
        () => resolve({ outcome: "unknown", errorCode: "provider_timeout" }),
        EMAIL_SEND_TIMEOUT_MS,
      );
    });
    try {
      const answer = await Promise.race([
        email.sender.send(message, { deliveryId: e.emailId, attempt: e.attempt }),
        timeout,
      ]);
      return checkedOutcome(answer);
    } catch {
      // Sent or not: we cannot tell, so it is never sent again.
      return { outcome: "unknown", errorCode: "adapter_error" };
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendEmails(): Promise<{ counts: Record<string, number>; more: boolean }> {
    const email = deps.email!;
    const counts: Record<string, number> = {
      emailsSent: 0,
      emailsRetrying: 0,
      emailsFailed: 0,
      emailsDeadLettered: 0,
      emailsUnknown: 0,
      emailsClaimLost: 0,
    };
    const keyOf: Record<string, string> = {
      sent: "emailsSent",
      retrying: "emailsRetrying",
      failed: "emailsFailed",
      dead_lettered: "emailsDeadLettered",
      unknown: "emailsUnknown",
    };
    const stopAt = now() + EMAIL_SEND_BUDGET_MS;
    while (now() < stopAt) {
      const claimed = await deps.store.claimEmails(EMAIL_CLAIM_LIMIT);
      if (claimed.length === 0) return { counts, more: false };
      for (const e of claimed) {
        const outcome = await sendOne(email, e, stopAt);
        try {
          const { status } = await deps.store.recordEmailResult({
            emailId: e.emailId,
            claimToken: e.claimToken,
            outcome: outcome.outcome,
            errorCode: outcome.outcome === "sent" ? null : outcome.errorCode,
            providerMessageId: outcome.outcome === "sent" ? outcome.providerMessageId : null,
          });
          const key = keyOf[status];
          if (key) counts[key]++;
        } catch (error) {
          // The row stays 'sending'; its lease runs out and it becomes 'unknown' (never resent).
          if (problemFromDatabase(error).code === "claim_lost") counts.emailsClaimLost++;
          else log.error({ emailId: e.emailId, ...safeErrorInfo(error) }, "E-mail result lost");
        }
      }
      if (claimed.length < EMAIL_CLAIM_LIMIT) return { counts, more: false };
    }
    return { counts, more: true };
  }

  async function runJob(request: AutomationRequest, fields: Record<string, unknown>) {
    const job = request.pathParameters.job;
    if (!isAutomationJob(job)) throw new AutomationProblem("not_found");
    if (job === "notification-emails" && deps.email === null) {
      throw new AutomationProblem("not_found"); // the e-mail gate is closed
    }
    fields.job = job;
    const key = request.headers.get("idempotency-key");
    if (key === null || !IDEMPOTENCY_KEY.test(key)) throw new AutomationProblem("invalid_request");
    const body = parseBody(runBody, request, { optional: true });
    const batchSize = Math.min(body.batchSize ?? DEFAULT_BATCH_SIZE, MAX_BATCH[job] ?? 1000);

    let begin;
    try {
      begin = await deps.store.beginJob(job, key);
    } catch (error) {
      throw problemFromDatabase(error);
    }
    fields.runId = begin.runId;
    if (begin.state === "busy") throw new AutomationProblem("busy", 5);
    if (begin.state === "done") {
      const stored = (begin.result ?? {}) as Partial<JobBatch>;
      fields.counts = stored.counts;
      return {
        status: 200,
        body: {
          job,
          runId: begin.runId,
          state: "done",
          counts: stored.counts ?? {},
          more: stored.more === true,
        },
      };
    }

    const run = { runId: begin.runId, execution: begin.execution };
    let outcome;
    try {
      outcome = await deps.store.runFencedJob(job, batchSize, run);
    } catch (error) {
      const problem = problemFromDatabase(error);
      // Commit unknown: the run may have finished; otherwise record the failure (own transaction).
      if (!(error instanceof AutomationCommitUnknownError)) {
        const code = (error as { code?: unknown }).code === "55P03" ? "lock_timeout" : "job_failed";
        await deps.store.failJob(run, code).catch((e: unknown) => {
          log.error({ job, ...safeErrorInfo(e) }, "Could not record the failed job");
        });
      }
      log.error({ job, runId: run.runId, ...safeErrorInfo(error) }, "Automation job failed");
      throw problem.code === "invalid_request" ? new AutomationProblem("unavailable", 5) : problem;
    }
    if (!outcome.finished) throw new AutomationProblem("superseded");

    let { counts, more } = outcome.batch;
    if (job === "notification-emails") {
      // Not fenced (design 6): each e-mail has its own claim token, lease and result.
      const sent = await sendEmails();
      counts = { ...counts, ...sent.counts };
      more = more || sent.more;
    }
    fields.counts = counts;
    return { status: 200, body: { job, runId: run.runId, state: "started", counts, more } };
  }

  // -------------------------------------------------------------------------- webhooks
  async function claimDeliveries(request: AutomationRequest, fields: Record<string, unknown>) {
    const body = parseBody(claimBody, request, { optional: true });
    if (deps.kms === null) throw new AutomationProblem("unavailable", 30);
    const claimed = await deps.store.claimDeliveries(body.limit ?? 10);
    const deliveries: SignedDelivery[] = [];
    const nowSeconds = Math.floor(now() / 1000);
    for (const d of claimed) {
      try {
        const sealed = await deps.store.deliverySecrets(d.deliveryId, d.claimToken);
        deliveries.push(await signDelivery(d, sealed, deps.kms, nowSeconds));
      } catch (error) {
        // Not handed out: its 5-minute lease runs out and the claim sweep retries it.
        log.error(
          { deliveryId: d.deliveryId, ...safeErrorInfo(error) },
          "Could not sign a claimed delivery",
        );
      }
    }
    fields.counts = { claimed: claimed.length, returned: deliveries.length };
    return { status: 200, body: { deliveries } };
  }

  async function recordResult(request: AutomationRequest, fields: Record<string, unknown>) {
    const deliveryId = request.pathParameters.deliveryId ?? "";
    if (!UUID.test(deliveryId)) throw new AutomationProblem("invalid_request");
    fields.deliveryId = deliveryId;
    const body = parseBody(resultBody, request, { optional: false });
    const result = await deps.store.recordDeliveryResult({
      deliveryId,
      claimToken: body.claimToken,
      httpStatus: body.httpStatus ?? null,
      errorCode: body.errorCode ?? null,
      durationMs: body.durationMs,
    });
    fields.deliveryStatus = result.status;
    return {
      status: 200,
      body: {
        status: result.status,
        ...(result.nextAttemptAt ? { nextAttemptAt: result.nextAttemptAt.toISOString() } : {}),
      },
    };
  }

  // -------------------------------------------------------------------------- dispatch
  async function dispatch(
    routeKey: AutomationRouteKey,
    request: AutomationRequest,
    fields: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    switch (routeKey) {
      case "GET /automation/v1/health":
        await deps.store.ping();
        return { status: 200, body: { ok: true } };
      case "POST /automation/v1/jobs/{job}/run":
        return runJob(request, fields);
      case "POST /automation/v1/webhook-deliveries/claim":
        return claimDeliveries(request, fields);
      case "POST /automation/v1/webhook-deliveries/{deliveryId}/result":
        return recordResult(request, fields);
      case "POST /automation/v1/workflow-errors": {
        const body = parseBody(workflowErrorBody, request, { optional: false });
        const recorded = await deps.store.recordWorkflowError(body.workflow, body.errorCode);
        return { status: 202, body: { recorded } };
      }
    }
  }

  function authenticate(request: AutomationRequest, routeKey: AutomationRouteKey) {
    const caller = request.caller;
    if (caller === null) throw new AutomationProblem("unauthorized");
    if (caller.expiresAt * 1000 <= now()) throw new AutomationProblem("unauthorized");
    // Defence in depth: the authorizer already refused every other client.
    if (caller.clientId !== deps.automationClientId) throw new AutomationProblem("forbidden");
    const needed = AUTOMATION_ROUTES[routeKey].scope;
    const known = caller.scopes.filter(
      (s) => s === "automation.jobs" || s === "automation.webhooks",
    );
    if (known.length === 0 || (needed !== null && !known.includes(needed))) {
      throw new AutomationProblem("forbidden");
    }
    return caller;
  }

  return {
    async handle(request: AutomationRequest): Promise<AutomationResponse> {
      const started = now();
      const fields: Record<string, unknown> = {};
      const routeKey = isAutomationRouteKey(request.routeKey) ? request.routeKey : null;
      let status: number;
      let body: unknown;
      let retryAfter: number | undefined;
      try {
        if (routeKey === null) throw new AutomationProblem("not_found");
        const caller = authenticate(request, routeKey);
        await checkRate(routeKey, caller.clientId);
        ({ status, body } = await dispatch(routeKey, request, fields));
      } catch (error) {
        let problem: AutomationProblem;
        if (error instanceof AutomationProblem) {
          problem = error;
        } else {
          problem = problemFromDatabase(error);
          if (problem.code === "unavailable") {
            log.error({ route: routeKey, ...safeErrorInfo(error) }, "Automation request failed");
          }
        }
        status = problem.status;
        retryAfter = problem.retryAfterSeconds;
        body = { error: { code: problem.code, requestId: request.requestId } };
      }
      log.info(
        { route: routeKey ?? "unknown", status, durationMs: now() - started, ...fields },
        "Automation request",
      );
      return {
        status,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "x-request-id": request.requestId,
          ...(retryAfter ? { "retry-after": String(retryAfter) } : {}),
        },
        body,
      };
    },
  };
}
