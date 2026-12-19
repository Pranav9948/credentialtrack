import { describe, expect, it } from "vitest";
import { IDEMPOTENCY_KEY } from "@/server/automation/service";
import { toJobBatch } from "@/server/automation/store";
import {
  codeOf,
  httpHeaders,
  loadWorkflow,
  next,
  nodeNamed,
  render,
  runCode,
} from "./n8n-workflow";

/**
 * Stage 15.9: the time-based webhook events (certificate.expiring, certificate.expired,
 * training.overdue). The job app.automation_emit_time_events (0060) decides which events happen,
 * only for organizations with a listening endpoint, once per dedupe key; the deliveries it queues
 * are sent by the "Outgoing webhook deliveries" workflow.
 */
const wf = loadWorkflow("webhook-time-events.json");
const START = "Start: this hour's run";
const HTTP = "POST /automation/v1/jobs/webhook-time-events/run";
const CHECK = "Check the answer";
const IF = "More to do?";
const COUNTS = toJobBatch("webhook-time-events", 500, { checked: 2, deliveries: 3 }).counts;

describe("webhook time events workflow", () => {
  it("is inactive, runs every hour at minute 20 (UTC) or by hand, and reports failures", () => {
    expect(wf).toMatchObject({ id: "ctTimeEvents0001", active: false });
    expect(wf.settings).toMatchObject({
      timezone: "UTC",
      saveDataSuccessExecution: "none",
      errorWorkflow: "ctErrorReport001",
    });
    expect(nodeNamed(wf, "Every hour at minute 20").parameters).toEqual({
      rule: { interval: [{ field: "cronExpression", expression: "20 * * * *" }] },
    });
  });

  it("start -> job -> check -> loop while there is more; nothing else", () => {
    expect(next(wf, "Run by hand")).toEqual([[START]]);
    expect(next(wf, "Every hour at minute 20")).toEqual([[START]]);
    expect(next(wf, START)).toEqual([[HTTP]]);
    expect(next(wf, HTTP)).toEqual([[CHECK]]);
    expect(next(wf, CHECK)).toEqual([[IF]]);
    expect(next(wf, IF)).toEqual([[HTTP], []]);
    expect(wf.nodes).toHaveLength(6);
  });

  it("calls only its job, with OAuth2, one key per UTC hour and batch, and safe retries", () => {
    const http = nodeNamed(wf, HTTP);
    expect(http).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
    expect(http.parameters).toMatchObject({
      url: "http://host.docker.internal:4010/automation/v1/jobs/webhook-time-events/run",
      authentication: "genericCredentialType",
      genericAuthType: "oAuth2Api",
    });
    expect(JSON.parse(String(http.parameters.jsonBody))).toEqual({ batchSize: 500 });
    const [header] = httpHeaders(http);
    expect(header.value).toBe("=webhook-time-events:{{ $json.runHour }}:{{ $json.batch }}");
    const [start] = runCode(codeOf(wf, START));
    expect(start.json).toEqual({ runHour: new Date().toISOString().slice(0, 13), batch: 1 });
    const key = render(header.value, start.json);
    expect(key).toMatch(/^webhook-time-events:\d{4}-\d{2}-\d{2}T\d{2}:1$/);
    expect(IDEMPOTENCY_KEY.test(key)).toBe(true);
  });

  it("keeps the two counts, loops while there is more, stops after 20 batches", () => {
    const nodes = { [START]: { runHour: "2026-12-19T11", batch: 1 } };
    const answer = { job: "webhook-time-events", runId: "r", state: "started", counts: COUNTS };
    expect(runCode(codeOf(wf, CHECK), { json: { ...answer, more: true }, nodes })[0].json).toEqual({
      runHour: "2026-12-19T11",
      batch: 2,
      more: true,
      stoppedAtLimit: false,
      lastBatch: { number: 1, state: "started", checked: 2, deliveries: 3 },
    });
    expect(
      runCode(codeOf(wf, CHECK), { json: { ...answer, more: true }, nodes, runIndex: 19 })[0].json,
    ).toMatchObject({ more: false, stoppedAtLimit: true });
    expect(() =>
      runCode(codeOf(wf, CHECK), { json: { ...answer, job: "overdue-training" }, nodes }),
    ).toThrow("unexpected_answer");
    expect(() =>
      runCode(codeOf(wf, CHECK), { json: { ...answer, counts: { checked: 1 } }, nodes }),
    ).toThrow("unexpected_answer");
  });
});
