import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAutomationHandler } from "@/lambda/automation-api";
import { createAutomationService } from "@/server/automation/service";
import { createPgAutomationStore, type AutomationPool } from "@/server/automation/store";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { generateSigningSecret, sealOutgoingSigningSecret } from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import { matchSignature, readSignedHeaders } from "@/server/integrations/webhooks/signature";
import {
  codeOf,
  evaluate,
  httpHeaders,
  loadWorkflow,
  nodeNamed,
  render,
  runCode,
  type Workflow,
} from "../automation/n8n-workflow";
import { APP_ROLE, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireAutomationLock, acquireExpiryJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 15.9: the committed n8n workflows against the REAL Automation API on PostgreSQL
 * (credentialtrack_test only). Each step is what the workflow does: the request comes from the
 * HTTP node's own body/key/URL template, and the answer goes through the workflow's own Code node.
 * Only the send to a receiver is simulated (no real webhook leaves this computer): its outcome is
 * given in the shape n8n 3.6.8 produces (checked in the local n8n probe).
 * Data is committed (as in automation-api.test.ts) and this file's organizations and job runs are
 * deleted afterwards. The automation lock keeps other automation test files out meanwhile.
 */
const AUTOMATION = "credentialtrack_automation";
const CLIENT = "7automationclientid0000000";
const NOW_S = () => Math.floor(Date.now() / 1000);
const TAG = `t159${randomUUID().slice(0, 8)}`;
const RUN = "POST /automation/v1/jobs/{job}/run";
const CLAIM_ROUTE = "POST /automation/v1/webhook-deliveries/claim";
const RESULT_ROUTE = "POST /automation/v1/webhook-deliveries/{deliveryId}/result";
const ERRORS_ROUTE = "POST /automation/v1/workflow-errors";

const deliveriesWf = loadWorkflow("webhook-deliveries.json");
const CLAIM = "POST /automation/v1/webhook-deliveries/claim";
const CHECK = "Check the claim";
const RESULT = "Result of the send";
const REPORT = "POST /automation/v1/webhook-deliveries/{deliveryId}/result";
const CHECK_RESULT = "Check the result";

type SendOutput = Record<string, unknown>;
/** The send outcomes, as the HTTP node's two outputs give them. */
const SENDS: Record<string, SendOutput> = {
  ok: { statusCode: 204, statusMessage: "No Content", headers: {}, data: "" },
  dns: {
    error: { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND hooks.x.com", name: "Error" },
  },
  gone: { statusCode: 410, statusMessage: "Gone", headers: {}, data: "" },
  redirect: { statusCode: 302, statusMessage: "Found", headers: { location: "https://a.b" } },
  server: { statusCode: 500, statusMessage: "Error", headers: {}, data: '{"email":"x@y.z"}' },
};

describe.skipIf(!hasTestDatabase)("n8n workflows against the Automation API (PostgreSQL)", () => {
  const orgs: Org[] = [];
  const secrets = new Map<string, string>();
  const labels = new Map<string, string>();
  let admin: pg.Client;
  let pool: pg.Pool;
  let handler: ReturnType<typeof createAutomationHandler>;
  // This file COMMITS certificates and cohorts (createOrg), which the cross-organization expiry and
  // reminder jobs would see: hold the expiry job lock too (lock order: see tests/db/test-db.ts).
  const releases: (() => Promise<void>)[] = [];
  let workflowErrorsSince: Date | undefined;
  const kms = new FakeKms("n8n-workflows-db-test-fake-kms-key-012345");

  beforeAll(async () => {
    releases.push(await acquireExpiryJobLock());
    releases.push(await acquireAutomationLock());
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    const url = new URL(TEST_DB.admin!);
    url.searchParams.set("options", `-c role=${AUTOMATION}`);
    pool = new pg.Pool({ connectionString: url.toString(), max: 2 });
    pool.on("error", () => {});
    const service = createAutomationService({
      store: createPgAutomationStore(pool as unknown as AutomationPool),
      edge: new FakeEdgeStore(),
      automationClientId: CLIENT,
      limits: { [RUN]: 10_000, [CLAIM_ROUTE]: 10_000, [RESULT_ROUTE]: 10_000, [ERRORS_ROUTE]: 100 },
      kms,
      email: null,
    });
    handler = createAutomationHandler(async () => service);
  }, 120_000); // may wait for the other files that hold these locks

  afterAll(async () => {
    try {
      if (orgs.length > 0) {
        const people = orgs.flatMap((o) => [
          o.owner,
          o.admin,
          o.coordinator,
          o.learner1,
          o.learner2,
        ]);
        await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [orgs.map((o) => o.id)]);
        await admin.query("DELETE FROM users WHERE id = ANY($1)", [people]);
      }
      await admin?.query("DELETE FROM automation_job_runs WHERE idempotency_key LIKE $1", [
        `%${TAG}%`,
      ]);
      if (workflowErrorsSince) {
        await admin.query(
          `DELETE FROM automation_job_runs
            WHERE job = 'workflow_error' AND started_at >= $1
              AND result = '{"workflow": "webhook_deliveries"}'::jsonb`,
          [workflowErrorsSince],
        );
      }
    } finally {
      await pool?.end();
      await admin?.end();
      for (const release of releases.reverse()) await release();
    }
  });

  async function committed(fn: (s: Session) => Promise<void>) {
    await admin.query("BEGIN");
    try {
      await fn(new Session(admin));
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  }

  /** An organization with one active endpoint (one sealed secret) listening for `events`. */
  async function orgWithEndpoint(label: string, events: string[]) {
    let o!: Org;
    let endpointId = "";
    const secret = generateSigningSecret();
    await committed(async (s) => {
      o = await s.createOrg(`${TAG}${label}`);
      // Committed events would be claimed by the event processor tests (as in reminders.test.ts).
      await s.q("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
      const ctx = { userId: o.owner, orgId: o.id };
      endpointId = (
        await s.as(
          APP_ROLE,
          "SELECT app.webhook_endpoint_create($1, $2, $3, $4) AS id",
          [o.id, o.integration, `https://hooks-${o.id.slice(0, 8)}.example.com/ct`, events],
          ctx,
        )
      ).rows[0].id as string;
      const secretId = randomUUID();
      const sealed = await sealOutgoingSigningSecret(
        kms,
        { organizationId: o.id, endpointId, secretId },
        secret,
      );
      await s.as(
        APP_ROLE,
        "SELECT app.webhook_endpoint_secret_add($1, $2, $3, $4, $5, $6, $7, $8)",
        [
          o.id,
          endpointId,
          secretId,
          sealed.kmsKeyArn,
          sealed.encryptedDataKey,
          sealed.iv,
          sealed.ciphertext,
          sealed.authTag,
        ],
        ctx,
      );
    });
    orgs.push(o);
    secrets.set(o.id, secret);
    labels.set(o.id, label);
    return { o, endpointId };
  }

  const ping = (o: Org, endpointId: string) =>
    committed(async (s) => {
      await s.as(APP_ROLE, "SELECT app.webhook_endpoint_send_ping($1, $2)", [o.id, endpointId], {
        userId: o.owner,
        orgId: o.id,
      });
    });

  const call = async (input: {
    routeKey: string;
    path?: Record<string, string>;
    key?: string;
    body?: unknown;
    scopes?: string;
    client?: string;
  }) => {
    const result = await handler({
      routeKey: input.routeKey,
      pathParameters: input.path,
      headers: {
        "content-type": "application/json",
        ...(input.key ? { "idempotency-key": input.key } : {}),
      },
      body: JSON.stringify(input.body ?? {}),
      requestContext: {
        requestId: "db-test-159",
        authorizer: {
          lambda: {
            clientId: input.client ?? CLIENT,
            scopes: input.scopes ?? "automation.jobs automation.webhooks",
            expiresAt: NOW_S() + 600,
          },
        },
      },
    });
    return { status: result.statusCode, body: JSON.parse(result.body) };
  };

  /** What n8n hands the next node for an API answer: the body, or the error item (409 etc.). */
  const asNodeOutput = (answer: { status: number; body: unknown }) =>
    answer.status === 200
      ? answer.body
      : {
          error: {
            status: answer.status,
            code: "ERR_BAD_REQUEST",
            message: `${answer.status} - ${JSON.stringify(JSON.stringify(answer.body))}`,
          },
        };

  /** The HTTP node of a job workflow, called as n8n would: its key template and its body. */
  async function runJobNode(wf: Workflow, name: string, json: Record<string, unknown>) {
    const http = nodeNamed(wf, name);
    const path = new URL(String(http.parameters.url)).pathname.split("/");
    const job = path[4];
    const key = render(httpHeaders(http)[0].value, json);
    // The workflows send batchSize 500; here 1, so the cross-organization jobs do at most a
    // little work on the shared test database.
    expect(JSON.parse(String(http.parameters.jsonBody))).toEqual({ batchSize: 500 });
    return call({ routeKey: RUN, path: { job }, key, body: { batchSize: 1 } });
  }

  /**
   * One run of "Outgoing webhook deliveries". `send` simulates the receiver for this file's
   * organizations; a delivery of anyone else is left alone (its lease runs out).
   */
  async function runDeliveries(send: (orgId: string) => SendOutput | undefined) {
    const handled: { org: string; outcome: unknown; deliveryId: string; body: unknown }[] = [];
    const claimNode = nodeNamed(deliveriesWf, CLAIM);
    const report = nodeNamed(deliveriesWf, REPORT);
    for (let round = 0; round < 20; round++) {
      const claim = await call({
        routeKey: CLAIM_ROUTE,
        body: JSON.parse(String(claimNode.parameters.jsonBody)),
      });
      expect(claim.status).toBe(200);
      const items = runCode(codeOf(deliveriesWf, CHECK), { json: claim.body });
      if (items.length === 0) break;
      const checked = items[0].json;
      const org = JSON.parse(String(checked.body)).organizationId as string;
      const outcome = send(org);
      if (!outcome) continue;
      const [result] = runCode(codeOf(deliveriesWf, RESULT), {
        json: outcome,
        nodes: { [CHECK]: checked },
      });
      const url = new URL(render(String(report.parameters.url), result.json));
      const deliveryId = url.pathname.split("/")[4];
      const body = JSON.parse(String(evaluate(String(report.parameters.jsonBody), result.json)));
      const answer = await call({ routeKey: RESULT_ROUTE, path: { deliveryId }, body });
      const [after] = runCode(codeOf(deliveriesWf, CHECK_RESULT), {
        json: asNodeOutput(answer),
        runIndex: round,
      });
      handled.push({ org, outcome: after.json.outcome, deliveryId, body });
      if (!after.json.more) break;
    }
    return handled;
  }

  const deliveryRows = async () =>
    (
      await admin.query(
        `SELECT d.organization_id, d.status::text AS status, d.last_error_code, d.attempts,
                (SELECT count(*)::int FROM webhook_delivery_attempts a
                  WHERE a.organization_id = d.organization_id AND a.delivery_id = d.id
                    AND a.duration_ms IS NOT NULL) AS timed
           FROM webhook_deliveries d WHERE d.organization_id = ANY($1)`,
        [orgs.map((o) => o.id)],
      )
    ).rows.map((r) => ({ ...r, label: labels.get(r.organization_id) }));

  it("deliveries: claim -> signed send -> result; the backend decides every outcome", async () => {
    const created = [];
    for (const label of Object.keys(SENDS))
      created.push(await orgWithEndpoint(label, ["webhook.ping"]));
    for (const { o, endpointId } of created) await ping(o, endpointId);

    const handled = await runDeliveries((org) => {
      const label = labels.get(org);
      return label ? SENDS[label] : undefined;
    });
    const mine = handled.filter((h) => labels.has(h.org));
    expect(mine.map((h) => [labels.get(h.org), h.outcome]).sort()).toEqual(
      [
        ["dns", "retrying"],
        ["gone", "failed"],
        ["ok", "succeeded"],
        ["redirect", "failed"],
        ["server", "retrying"],
      ].sort(),
    );
    // What reached the API: a claim token, ONE status or error code and a duration - nothing else.
    for (const h of mine) {
      expect(Object.keys(h.body as object).sort()).toEqual(
        expect.arrayContaining(["claimToken", "durationMs"]),
      );
      expect(Object.keys(h.body as object)).toHaveLength(3);
      expect(JSON.stringify(h.body)).not.toMatch(/x@y\.z|hooks\.|location/);
    }

    const rows = await deliveryRows();
    expect(
      rows.map((r) => [r.label, r.status, r.last_error_code, r.attempts, r.timed]).sort(),
    ).toEqual(
      [
        ["dns", "retrying", "dns_error", 1, 1],
        ["gone", "failed", "gone", 1, 1],
        ["ok", "succeeded", null, 1, 1],
        ["redirect", "failed", "redirect_refused", 1, 1],
        ["server", "retrying", "http_500", 1, 1],
      ].sort(),
    );

    // A second run at once sends nothing of ours: retries wait for the backend's next_attempt_at.
    const again = await runDeliveries((org) => (labels.has(org) ? SENDS.ok : undefined));
    expect(again.filter((h) => labels.has(h.org))).toEqual([]);

    // A repeated report (e.g. a retried call whose first answer was lost) is refused with 409
    // claim_lost; the workflow goes on and nothing changes.
    const ok = mine.find((h) => labels.get(h.org) === "ok")!;
    const replay = await call({
      routeKey: RESULT_ROUTE,
      path: { deliveryId: ok.deliveryId },
      body: ok.body,
    });
    expect(replay).toMatchObject({ status: 409, body: { error: { code: "claim_lost" } } });
    const [after] = runCode(codeOf(deliveriesWf, CHECK_RESULT), { json: asNodeOutput(replay) });
    expect(after.json).toMatchObject({ outcome: "claim_lost", more: true });
    expect(await deliveryRows()).toEqual(rows);
  });

  it("deliveries: each request is signed for its own organization; foreign tokens are refused", async () => {
    const a = await orgWithEndpoint("isoa", ["webhook.ping"]);
    const b = await orgWithEndpoint("isob", ["webhook.ping"]);
    await ping(a.o, a.endpointId);
    await ping(b.o, b.endpointId);

    const claimed: Record<string, unknown>[] = [];
    const claimNode = nodeNamed(deliveriesWf, CLAIM);
    for (let i = 0; i < 20 && claimed.length < 2; i++) {
      const claim = await call({
        routeKey: CLAIM_ROUTE,
        body: JSON.parse(String(claimNode.parameters.jsonBody)),
      });
      const items = runCode(codeOf(deliveriesWf, CHECK), { json: claim.body });
      if (items.length === 0) break;
      if ([a.o.id, b.o.id].includes(JSON.parse(String(items[0].json.body)).organizationId)) {
        claimed.push(items[0].json);
      }
    }
    expect(claimed).toHaveLength(2);
    const byOrg = (o: Org) =>
      claimed.find((c) => JSON.parse(String(c.body)).organizationId === o.id)!;
    for (const [own, other] of [
      [a.o, b.o],
      [b.o, a.o],
    ]) {
      const c = byOrg(own);
      const headers = new Map(Object.entries(c.headers as Record<string, string>));
      const signed = readSignedHeaders({ get: (n) => headers.get(n) ?? null }, NOW_S());
      expect(signed.ok).toBe(true);
      if (!signed.ok) return;
      const body = Buffer.from(String(c.body), "utf8");
      const key = (o: Org) => [{ key: 1, secret: Buffer.from(secrets.get(o.id)!) }];
      expect(matchSignature(key(own), signed.value, body)).toBe(1);
      expect(matchSignature(key(other), signed.value, body)).toBeNull();
    }

    // B's claim token cannot settle A's delivery (the workflow sees claim_lost; nothing changes).
    const ca = byOrg(a.o);
    const cb = byOrg(b.o);
    const forged = await call({
      routeKey: RESULT_ROUTE,
      path: { deliveryId: String(ca.deliveryId) },
      body: { claimToken: cb.claimToken, httpStatus: 204, durationMs: 5 },
    });
    expect(forged).toMatchObject({ status: 409, body: { error: { code: "claim_lost" } } });
    for (const c of [ca, cb]) {
      const [result] = runCode(codeOf(deliveriesWf, RESULT), {
        json: SENDS.ok,
        nodes: { [CHECK]: c },
      });
      const body = JSON.parse(
        String(evaluate(String(nodeNamed(deliveriesWf, REPORT).parameters.jsonBody), result.json)),
      );
      const answer = await call({
        routeKey: RESULT_ROUTE,
        path: { deliveryId: String(c.deliveryId) },
        body,
      });
      expect(answer).toEqual({ status: 200, body: { status: "succeeded" } });
    }
  });

  it("authentication: only the automation client, only with the route's scope", async () => {
    const claimBody = JSON.parse(String(nodeNamed(deliveriesWf, CLAIM).parameters.jsonBody));
    expect(
      await call({ routeKey: CLAIM_ROUTE, body: claimBody, scopes: "automation.jobs" }),
    ).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    expect(
      await call({ routeKey: CLAIM_ROUTE, body: claimBody, client: "7someotherclient000000000" }),
    ).toMatchObject({ status: 403 });
    expect(
      await call({
        routeKey: RESULT_ROUTE,
        path: { deliveryId: randomUUID() },
        body: { claimToken: randomUUID(), httpStatus: 200, durationMs: 1 },
        scopes: "automation.jobs",
      }),
    ).toMatchObject({ status: 403 });
    expect(
      await call({
        routeKey: ERRORS_ROUTE,
        body: { workflow: "webhook_deliveries", errorCode: "unexpected_answer" },
        scopes: "automation.webhooks",
      }),
    ).toMatchObject({ status: 403 });
    const certWf = loadWorkflow("certificate-reminders.json");
    const http = nodeNamed(certWf, "POST /automation/v1/jobs/certificate-reminders/run");
    expect(
      await call({
        routeKey: RUN,
        path: { job: "certificate-reminders" },
        key: render(httpHeaders(http)[0].value, { runDate: TAG, batch: 1 }),
        scopes: "automation.webhooks",
      }),
    ).toMatchObject({ status: 403 });
  });

  it("certificate expiry: both jobs answer what the workflow checks; a repeat is a replay", async () => {
    const wf = loadWorkflow("certificate-reminders.json");
    const start = { runDate: TAG, batch: 1 };
    const flags = await runJobNode(
      wf,
      "POST /automation/v1/jobs/certificate-expiry-flags/run",
      start,
    );
    expect(flags).toMatchObject({ status: 200, body: { state: "started" } });
    const [afterFlags] = runCode(codeOf(wf, "Check the flags answer"), {
      json: flags.body,
      nodes: { "Start: today's run": start },
    });
    expect(afterFlags.json).toMatchObject({ runDate: TAG, batch: 2 });

    const [startRem] = runCode(codeOf(wf, "Start: reminders"), {
      json: { ...afterFlags.json, runDate: "2026-12-19" },
    });
    expect(startRem.json).toEqual({ runDate: "2026-12-19", batch: 1 });
    const remStart = { runDate: TAG, batch: 1 };
    const rem = await runJobNode(
      wf,
      "POST /automation/v1/jobs/certificate-reminders/run",
      remStart,
    );
    expect(rem).toMatchObject({ status: 200, body: { state: "started" } });
    const check = (json: unknown) =>
      runCode(codeOf(wf, "Check the reminders answer"), {
        json,
        nodes: { "Start: reminders": remStart },
      })[0].json;
    expect(check(rem.body)).toMatchObject({ lastBatch: { number: 1, state: "started" } });

    // Same key again (n8n retry, or the workflow run twice on one day): replayed, not re-run.
    const replay = await runJobNode(
      wf,
      "POST /automation/v1/jobs/certificate-reminders/run",
      remStart,
    );
    expect(replay).toMatchObject({ status: 200, body: { state: "done" } });
    expect(replay.body.counts).toEqual(rem.body.counts);
    expect(check(replay.body)).toMatchObject({ lastBatch: { state: "done" } });
  });

  it("time events: an expiring certificate becomes one signed delivery, only where listened for", async () => {
    const listening = await orgWithEndpoint("evta", ["certificate.expiring"]);
    const notListening = await orgWithEndpoint("evtb", ["webhook.ping"]);
    await committed(async (s) => {
      await s.q("SET LOCAL session_replication_role = replica");
      await s.q(
        "UPDATE certificates SET expires_at = now() + interval '10 days' WHERE id = ANY($1)",
        [[listening.o.certificate, notListening.o.certificate]],
      );
    });
    const wf = loadWorkflow("webhook-time-events.json");
    const start = { runHour: `${TAG}T00`, batch: 1 };
    const events = async () =>
      (
        await admin.query(
          `SELECT organization_id, event_type FROM outgoing_events WHERE organization_id = ANY($1)`,
          [[listening.o.id, notListening.o.id]],
        )
      ).rows;
    // Batches of 1 until this file's event is there (other test data may come first).
    for (let batch = 1; batch <= 20 && (await events()).length === 0; batch++) {
      const answer = await runJobNode(wf, "POST /automation/v1/jobs/webhook-time-events/run", {
        ...start,
        batch,
      });
      expect(answer.status).toBe(200);
      const [out] = runCode(codeOf(wf, "Check the answer"), {
        json: answer.body,
        nodes: { "Start: this hour's run": start },
        runIndex: batch - 1,
      });
      if (!out.json.more) break;
    }
    expect(await events()).toEqual([
      { organization_id: listening.o.id, event_type: "certificate.expiring" },
    ]);

    const handled = await runDeliveries((org) => (org === listening.o.id ? SENDS.ok : undefined));
    expect(handled.filter((h) => h.org === listening.o.id).map((h) => h.outcome)).toEqual([
      "succeeded",
    ]);
  });

  it("workflow errors: the error workflow's two codes are accepted and stored", async () => {
    const wf = loadWorkflow("workflow-errors.json");
    const [codes] = runCode(codeOf(wf, "Reduce to two codes"), {
      json: {
        execution: {
          error: { message: "getaddrinfo ENOTFOUND hooks.customer.com" },
          lastNodeExecuted: "Result of the send",
        },
        workflow: { id: "ctWebhookSend001" },
      },
    });
    const http = nodeNamed(wf, "POST /automation/v1/workflow-errors");
    const body = JSON.parse(String(evaluate(String(http.parameters.jsonBody), codes.json)));
    expect(body).toEqual({ workflow: "webhook_deliveries", errorCode: "workflow_failed" });
    const since = (await admin.query("SELECT now() AS t")).rows[0].t as Date;
    workflowErrorsSince ??= since;
    const answer = await call({ routeKey: ERRORS_ROUTE, body });
    expect(answer).toEqual({ status: 202, body: { recorded: true } });
    // Stored: the two codes only (no message, URL or host).
    const { rows } = await admin.query(
      `SELECT result, error_code, status::text AS status FROM automation_job_runs
        WHERE job = 'workflow_error' AND started_at >= $1`,
      [since],
    );
    expect(rows).toEqual([
      {
        result: { workflow: "webhook_deliveries" },
        error_code: "workflow_failed",
        status: "failed",
      },
    ]);
  });
});
