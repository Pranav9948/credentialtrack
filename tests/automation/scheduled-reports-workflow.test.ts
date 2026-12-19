import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IDEMPOTENCY_KEY } from "@/server/automation/service";

/**
 * Stage 15.7: the two scheduled-report workflows. n8n only starts the `scheduled-reports` job
 * (hourly) and the `report-notices` job (every 15 minutes) and keeps counts; CredentialTrack
 * chooses the due schedules, queues the exports, builds the files and tells the owners.
 */
interface WorkflowNode {
  name: string;
  type: string;
  parameters: Record<string, unknown>;
  [key: string]: unknown;
}
const load = (file: string) =>
  JSON.parse(readFileSync(path.join("automation", "n8n", "workflows", file), "utf8"));
const START = "Start: this run";
const CHECK = "Check the answer";
const IF = "More to do?";

function helpers(workflow: { nodes: WorkflowNode[]; connections: Record<string, unknown> }) {
  const byName = (name: string) => workflow.nodes.find((n) => n.name === name)!;
  const code = (name: string) => String(byName(name).parameters.jsCode);
  const next = (from: string) =>
    ((workflow.connections[from] as { main: { node: string }[][] } | undefined)?.main ?? []).map(
      (out) => out.map((c) => c.node),
    );
  const runCode = (
    js: string,
    input: { answer?: unknown; runIndex?: number; start?: Record<string, unknown> } = {},
  ): { json: Record<string, unknown> }[] => {
    const $input = { first: () => ({ json: input.answer }) };
    const $ = (name: string) => {
      if (name !== START) throw new Error(`unknown node ${name}`);
      return { first: () => ({ json: input.start ?? {} }) };
    };
    return new Function("$input", "$runIndex", "$", js)($input, input.runIndex ?? 0, $);
  };
  return { byName, code, next, runCode };
}
const render = (template: string, json: Record<string, unknown>) =>
  template.replace(/^=/, "").replace(/\{\{\s*\$json\.(\w+)\s*\}\}/g, (_, k) => String(json[k]));

// ------------------------------------------------------------------------- scheduled-reports
describe("scheduled-reports workflow", () => {
  const workflow = load("scheduled-reports.json");
  const { byName, code, next, runCode } = helpers(workflow);
  const HTTP = "POST /automation/v1/jobs/scheduled-reports/run";
  const TRIGGER = "Every hour (minute 5, UTC)";
  const START_JSON = { runHour: "2026-12-19T06", batch: 1 };
  const COUNTS = { checked: 3, queued: 2, waiting: 1, paused: 0 };
  const answer = (over: Record<string, unknown> = {}) => ({
    job: "scheduled-reports",
    runId: "11111111-1111-4111-8111-111111111111",
    state: "started",
    counts: COUNTS,
    more: false,
    ...over,
  });
  const check = (a: unknown, runIndex = 0) =>
    runCode(code(CHECK), { answer: a, runIndex, start: START_JSON })[0].json;

  it("is inactive, runs hourly at minute 5 (UTC) or by hand", () => {
    expect(workflow).toMatchObject({ id: "ctSchedReports01", active: false });
    expect(workflow.settings).toMatchObject({ timezone: "UTC", saveDataSuccessExecution: "none" });
    expect(byName(TRIGGER).parameters).toEqual({
      rule: { interval: [{ field: "cronExpression", expression: "5 * * * *" }] },
    });
  });

  it("start -> job -> check -> loop while there is more; nothing else", () => {
    expect(next("Run by hand")).toEqual([[START]]);
    expect(next(TRIGGER)).toEqual([[START]]);
    expect(next(START)).toEqual([[HTTP]]);
    expect(next(HTTP)).toEqual([[CHECK]]);
    expect(next(CHECK)).toEqual([[IF]]);
    expect(next(IF)).toEqual([[HTTP], []]);
    expect(workflow.nodes).toHaveLength(6);
  });

  it("calls only the scheduled-reports job with OAuth2, batches of 100, a key per UTC hour", () => {
    const http = byName(HTTP);
    expect(http.parameters).toMatchObject({
      method: "POST",
      url: "http://host.docker.internal:4010/automation/v1/jobs/scheduled-reports/run",
      authentication: "genericCredentialType",
      genericAuthType: "oAuth2Api",
    });
    expect(JSON.parse(String(http.parameters.jsonBody))).toEqual({ batchSize: 100 });
    expect(http).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
    expect(http.parameters.options).toMatchObject({
      redirect: { redirect: { followRedirects: false } },
    });
    const [header] = (http.parameters.headerParameters as { parameters: { value: string }[] })
      .parameters;
    const [start] = runCode(code(START));
    expect(start.json).toEqual({
      runHour: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}$/),
      batch: 1,
    });
    expect(start.json.runHour).toBe(new Date().toISOString().slice(0, 13));
    const key = render(header.value, start.json);
    expect(key).toMatch(/^scheduled-reports:\d{4}-\d{2}-\d{2}T\d{2}:1$/);
    expect(IDEMPOTENCY_KEY.test(key)).toBe(true);
    // The same hour gives the same keys (a second run is a replay); the next batch a new key.
    expect(render(header.value, { ...start.json, batch: 2 })).toBe(key.replace(/:1$/, ":2"));
  });

  it("keeps counts only and loops while the API says there is more", () => {
    const out = check(answer({ more: true, filters: { learner: "Jane" }, exportId: "x" }));
    expect(out).toEqual({
      runHour: "2026-12-19T06",
      batch: 2,
      more: true,
      stoppedAtLimit: false,
      attention: true,
      lastBatch: { number: 1, state: "started", ...COUNTS },
    });
    expect(JSON.stringify(out)).not.toMatch(/Jane|1111|exportId/);
  });

  it("stops the loop when a full batch made no progress (every schedule waiting)", () => {
    const out = check(
      answer({ more: true, counts: { checked: 100, queued: 0, waiting: 100, paused: 0 } }),
    );
    expect(out).toMatchObject({ more: false, stoppedAtLimit: false, attention: true });
  });

  it("accepts a replayed batch and stops after 10 batches", () => {
    expect(check(answer({ state: "done" }))).toMatchObject({ lastBatch: { state: "done" } });
    expect(check(answer({ more: true }), 9)).toMatchObject({ more: false, stoppedAtLimit: true });
  });

  it.each([
    ["an error answer", { error: { code: "busy" } }],
    ["another job", answer({ job: "report-notices" })],
    ["a missing count", answer({ counts: { checked: 1, queued: 1, waiting: 0 } })],
    ["a negative count", answer({ counts: { ...COUNTS, queued: -1 } })],
    ["a count that is not a number", answer({ counts: { ...COUNTS, waiting: "1" } })],
    ["an unknown state", answer({ state: "running" })],
  ])("fails the run on %s", (_, bad) => {
    expect(() => check(bad)).toThrow("unexpected_answer");
  });

  it("the code does no network, database, file or environment work", () => {
    for (const name of [START, CHECK]) {
      expect(code(name)).not.toMatch(/require\(|import |fetch\(|\$env|process\.|postgres|\$http/);
    }
  });
});

// ------------------------------------------------------------------------- report-notices
describe("report-notices workflow", () => {
  const workflow = load("report-notices.json");
  const { byName, code, next, runCode } = helpers(workflow);
  const HTTP = "POST /automation/v1/jobs/report-notices/run";
  const TRIGGER = "Every 15 minutes";
  const START_JSON = { runAt: "2026-12-19T06:15", batch: 1 };
  const answer = (over: Record<string, unknown> = {}) => ({
    job: "report-notices",
    runId: "11111111-1111-4111-8111-111111111111",
    state: "started",
    counts: { checked: 4, created: 3 },
    more: false,
    ...over,
  });
  const check = (a: unknown, runIndex = 0) =>
    runCode(code(CHECK), { answer: a, runIndex, start: START_JSON })[0].json;

  it("is inactive, runs every 15 minutes (UTC) or by hand", () => {
    expect(workflow).toMatchObject({ id: "ctReportNotice01", active: false });
    expect(workflow.settings).toMatchObject({ timezone: "UTC", saveDataSuccessExecution: "none" });
    expect(byName(TRIGGER).parameters).toEqual({
      rule: { interval: [{ field: "minutes", minutesInterval: 15 }] },
    });
    expect(next("Run by hand")).toEqual([[START]]);
    expect(next(TRIGGER)).toEqual([[START]]);
    expect(next(START)).toEqual([[HTTP]]);
    expect(next(HTTP)).toEqual([[CHECK]]);
    expect(next(CHECK)).toEqual([[IF]]);
    expect(next(IF)).toEqual([[HTTP], []]);
  });

  it("calls only the report-notices job with OAuth2 and a key per UTC minute", () => {
    const http = byName(HTTP);
    expect(http.parameters).toMatchObject({
      url: "http://host.docker.internal:4010/automation/v1/jobs/report-notices/run",
      genericAuthType: "oAuth2Api",
    });
    expect(JSON.parse(String(http.parameters.jsonBody))).toEqual({ batchSize: 500 });
    const [header] = (http.parameters.headerParameters as { parameters: { value: string }[] })
      .parameters;
    const [start] = runCode(code(START));
    const key = render(header.value, start.json);
    expect(key).toMatch(/^report-notices:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:1$/);
    expect(IDEMPOTENCY_KEY.test(key)).toBe(true);
  });

  it("keeps counts only, loops while there is more, stops after 10 batches", () => {
    const out = check(answer({ more: true, title: "Your scheduled learners report is ready" }));
    expect(out).toEqual({
      runAt: "2026-12-19T06:15",
      batch: 2,
      more: true,
      stoppedAtLimit: false,
      lastBatch: { number: 1, state: "started", checked: 4, created: 3 },
    });
    expect(JSON.stringify(out)).not.toMatch(/learners|1111/);
    expect(check(answer({ more: true }), 9)).toMatchObject({ more: false, stoppedAtLimit: true });
    expect(check(answer({ state: "done" }))).toMatchObject({ lastBatch: { state: "done" } });
  });

  it.each([
    ["an error answer", { error: { code: "unavailable" } }],
    ["another job", answer({ job: "scheduled-reports" })],
    ["a missing count", answer({ counts: { checked: 1 } })],
  ])("fails the run on %s", (_, bad) => {
    expect(() => check(bad)).toThrow("unexpected_answer");
  });
});
