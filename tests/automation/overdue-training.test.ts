import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IDEMPOTENCY_KEY } from "@/server/automation/service";
import { notificationHref } from "@/server/training/notifications";

/**
 * Stage 15.5: the overdue-training workflow file and the in-app links of its notices. The
 * decisions (who is overdue, who gets the summary, duplicates) are made by the database function
 * app.automation_create_overdue_notices and are tested on PostgreSQL in tests/db/automation*.ts.
 */
const FILE = path.join("automation", "n8n", "workflows", "overdue-training.json");
const workflow = JSON.parse(readFileSync(FILE, "utf8"));

interface WorkflowNode {
  name: string;
  type: string;
  parameters: Record<string, unknown>;
  [key: string]: unknown;
}
const nodes: WorkflowNode[] = workflow.nodes;
const node = (type: string) => {
  const found = nodes.filter((n) => n.type === type);
  expect(found, type).toHaveLength(1);
  return found[0];
};
const codeNode = (name: string) => {
  const found = nodes.find((n) => n.name === name);
  expect(found?.type).toBe("n8n-nodes-base.code");
  return String(found!.parameters.jsCode);
};
const next = (from: string) =>
  (workflow.connections[from]?.main ?? []).map((out: { node: string }[]) => out.map((c) => c.node));

/** Runs a Code node's JavaScript the way n8n does: `$input`, `$runIndex` and `$(node)`. */
function runCode(
  code: string,
  input: { answer?: unknown; runIndex?: number; start?: unknown } = {},
): { json: Record<string, unknown> }[] {
  const $input = { first: () => ({ json: input.answer }) };
  const $ = (name: string) => {
    if (name !== "Start: today's run") throw new Error(`unknown node ${name}`);
    return { first: () => ({ json: input.start }) };
  };
  return new Function("$input", "$runIndex", "$", code)($input, input.runIndex ?? 0, $);
}

/** n8n's expression syntax, enough for the header template. */
const render = (template: string, json: Record<string, unknown>) =>
  template.replace(/^=/, "").replace(/\{\{\s*\$json\.(\w+)\s*\}\}/g, (_, k) => String(json[k]));

const START = "Start: today's run";
const HTTP = "POST /automation/v1/jobs/overdue-training/run";
const CHECK = "Check the answer";
const IF = "More to do?";
const COUNTS = { checked: 3, created: 3, learnerNotices: 2, summaries: 1, skipped: 0 };

describe("overdue notices in the app", () => {
  it("lead learners to their training and staff to the cohorts page", () => {
    expect(notificationHref("acme", { kind: "training_overdue", requestId: null })).toBe(
      "/org/acme/my-training",
    );
    expect(notificationHref("acme", { kind: "overdue_summary", requestId: null })).toBe(
      "/org/acme/cohorts",
    );
  });
});

describe("overdue-training workflow", () => {
  it("is scheduled daily at 06:15 UTC and can be run by hand", () => {
    expect(workflow.settings.timezone).toBe("UTC");
    const schedule = node("n8n-nodes-base.scheduleTrigger");
    expect(schedule.parameters).toEqual({
      rule: { interval: [{ field: "cronExpression", expression: "15 6 * * *" }] },
    });
    node("n8n-nodes-base.manualTrigger");
  });

  it("start -> job -> check -> loop while there is more; nothing else", () => {
    expect(next("Run by hand")).toEqual([[START]]);
    expect(next("Every day 06:15 UTC")).toEqual([[START]]);
    expect(next(START)).toEqual([[HTTP]]);
    expect(next(HTTP)).toEqual([[CHECK]]);
    expect(next(CHECK)).toEqual([[IF]]);
    expect(next(IF)).toEqual([[HTTP], []]);
    expect(nodes).toHaveLength(6);
  });

  it("calls only the overdue-training job, with OAuth2, a key and safe retries", () => {
    const http = node("n8n-nodes-base.httpRequest");
    expect(http.parameters).toMatchObject({
      method: "POST",
      url: "http://host.docker.internal:4010/automation/v1/jobs/overdue-training/run",
      authentication: "genericCredentialType",
      genericAuthType: "oAuth2Api",
      sendBody: true,
      specifyBody: "json",
    });
    expect(JSON.parse(String(http.parameters.jsonBody))).toEqual({ batchSize: 500 });
    // A retry repeats the SAME key: a failed run is executed again, a finished one is replayed.
    expect(http).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
    const headers = (http.parameters.headerParameters as { parameters: unknown[] }).parameters;
    expect(headers).toEqual([
      { name: "Idempotency-Key", value: "=overdue-training:{{ $json.runDate }}:{{ $json.batch }}" },
    ]);
  });

  it("the key: one per UTC day and batch, accepted by the API", () => {
    const [start] = runCode(codeNode(START));
    expect(start.json).toEqual({ runDate: new Date().toISOString().slice(0, 10), batch: 1 });
    const http = node("n8n-nodes-base.httpRequest");
    const template = (http.parameters.headerParameters as { parameters: { value: string }[] })
      .parameters[0].value;
    const key = render(template, start.json);
    expect(key).toMatch(/^overdue-training:\d{4}-\d{2}-\d{2}:1$/);
    expect(IDEMPOTENCY_KEY.test(key)).toBe(true);
    expect(IDEMPOTENCY_KEY.test(render(template, { runDate: "2026-12-19", batch: 20 }))).toBe(true);
  });

  it("continues with the next batch key while the API says there is more", () => {
    const start = { runDate: "2026-12-19", batch: 1 };
    const [out] = runCode(codeNode(CHECK), {
      start,
      runIndex: 0,
      answer: { job: "overdue-training", runId: "r", state: "started", counts: COUNTS, more: true },
    });
    expect(out.json).toEqual({
      runDate: "2026-12-19",
      batch: 2,
      more: true,
      stoppedAtLimit: false,
      lastBatch: { number: 1, state: "started", ...COUNTS },
    });
  });

  it("accepts a replayed batch (state done) and stops when there is no more", () => {
    const [out] = runCode(codeNode(CHECK), {
      start: { runDate: "2026-12-19", batch: 1 },
      runIndex: 2,
      answer: { job: "overdue-training", state: "done", counts: COUNTS, more: false },
    });
    expect(out.json).toMatchObject({ batch: 4, more: false, stoppedAtLimit: false });
  });

  it("stops after 20 batches (the next day's run continues)", () => {
    const [out] = runCode(codeNode(CHECK), {
      start: { runDate: "2026-12-19", batch: 1 },
      runIndex: 19,
      answer: { job: "overdue-training", state: "started", counts: COUNTS, more: true },
    });
    expect(out.json).toMatchObject({ more: false, stoppedAtLimit: true });
  });

  it("keeps counts only: names, ids and other fields of the answer are dropped", () => {
    const [out] = runCode(codeNode(CHECK), {
      start: { runDate: "2026-12-19", batch: 1 },
      answer: {
        job: "overdue-training",
        runId: "11111111-1111-4111-8111-111111111111",
        state: "started",
        counts: { ...COUNTS, learnerEmail: 1 },
        more: false,
        learner: "someone@example.com",
      },
    });
    const text = JSON.stringify(out.json);
    expect(text).not.toContain("example.com");
    expect(text).not.toContain("1111");
    expect(text).not.toContain("learnerEmail");
  });

  it.each([
    ["an error answer", { error: { code: "busy" } }],
    ["another job", { job: "retention-cleanup", state: "started", counts: COUNTS }],
    ["an unknown state", { job: "overdue-training", state: "running", counts: COUNTS }],
    ["missing counts", { job: "overdue-training", state: "started" }],
    [
      "a count that is not a whole number",
      { job: "overdue-training", state: "started", counts: { ...COUNTS, created: 1.5 } },
    ],
    [
      "a negative count",
      { job: "overdue-training", state: "started", counts: { ...COUNTS, skipped: -1 } },
    ],
  ])("fails the run on %s", (_, answer) => {
    expect(() =>
      runCode(codeNode(CHECK), { start: { runDate: "2026-12-19", batch: 1 }, answer }),
    ).toThrow("unexpected_answer");
  });

  it("does no database or file work and reads no environment", () => {
    for (const name of [START, CHECK]) {
      const code = codeNode(name);
      expect(code).not.toMatch(/require\(|import |fetch\(|\$env|process\.|postgres|\$http/);
    }
  });
});
