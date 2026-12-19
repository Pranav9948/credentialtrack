import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IDEMPOTENCY_KEY } from "@/server/automation/service";

/**
 * Stage 15.6: the notification e-mail workflow. n8n only starts the `notification-emails` job and
 * keeps counts; CredentialTrack chooses recipients, renders, sends and records every e-mail.
 */
const FILE = path.join("automation", "n8n", "workflows", "notification-emails.json");
const workflow = JSON.parse(readFileSync(FILE, "utf8"));

interface WorkflowNode {
  name: string;
  type: string;
  parameters: Record<string, unknown>;
  [key: string]: unknown;
}
const nodes: WorkflowNode[] = workflow.nodes;
const START = "Start: this run";
const HTTP = "POST /automation/v1/jobs/notification-emails/run";
const CHECK = "Check the answer";
const IF = "More to do?";

const byName = (name: string) => nodes.find((n) => n.name === name)!;
const code = (name: string) => String(byName(name).parameters.jsCode);
const next = (from: string) =>
  (workflow.connections[from]?.main ?? []).map((out: { node: string }[]) => out.map((c) => c.node));
function runCode(
  js: string,
  input: { answer?: unknown; runIndex?: number } = {},
): { json: Record<string, unknown> }[] {
  const $input = { first: () => ({ json: input.answer }) };
  const $ = (name: string) => {
    if (name !== START) throw new Error(`unknown node ${name}`);
    return { first: () => ({ json: { runAt: "2026-12-19T06:05", batch: 1 } }) };
  };
  return new Function("$input", "$runIndex", "$", js)($input, input.runIndex ?? 0, $);
}
const render = (template: string, json: Record<string, unknown>) =>
  template.replace(/^=/, "").replace(/\{\{\s*\$json\.(\w+)\s*\}\}/g, (_, k) => String(json[k]));

const COUNTS = {
  checked: 2,
  queued: 2,
  emailsSent: 2,
  emailsRetrying: 0,
  emailsFailed: 0,
  emailsDeadLettered: 0,
  emailsUnknown: 0,
  emailsClaimLost: 0,
};
const answer = (over: Record<string, unknown> = {}) => ({
  job: "notification-emails",
  runId: "11111111-1111-4111-8111-111111111111",
  state: "started",
  counts: COUNTS,
  more: false,
  ...over,
});

describe("notification e-mail workflow", () => {
  it("is inactive, runs every 5 minutes (UTC) or by hand", () => {
    expect(workflow.active).toBe(false);
    expect(workflow.settings).toMatchObject({ timezone: "UTC", saveDataSuccessExecution: "none" });
    expect(byName("Every 5 minutes").parameters).toEqual({
      rule: { interval: [{ field: "minutes", minutesInterval: 5 }] },
    });
  });

  it("start -> job -> check -> loop while there is more; nothing else", () => {
    expect(next("Run by hand")).toEqual([[START]]);
    expect(next("Every 5 minutes")).toEqual([[START]]);
    expect(next(START)).toEqual([[HTTP]]);
    expect(next(HTTP)).toEqual([[CHECK]]);
    expect(next(CHECK)).toEqual([[IF]]);
    expect(next(IF)).toEqual([[HTTP], []]);
    expect(nodes).toHaveLength(6);
  });

  it("calls only the notification-emails job with OAuth2, a key and safe retries", () => {
    const http = byName(HTTP);
    expect(http.parameters).toMatchObject({
      method: "POST",
      url: "http://host.docker.internal:4010/automation/v1/jobs/notification-emails/run",
      authentication: "genericCredentialType",
      genericAuthType: "oAuth2Api",
    });
    expect(JSON.parse(String(http.parameters.jsonBody))).toEqual({ batchSize: 100 });
    expect(http).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
    const [header] = (http.parameters.headerParameters as { parameters: { value: string }[] })
      .parameters;
    const [start] = runCode(code(START));
    expect(start.json.runAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    const key = render(header.value, start.json);
    expect(key).toMatch(/^notification-emails:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:1$/);
    expect(IDEMPOTENCY_KEY.test(key)).toBe(true);
  });

  it("keeps counts only and loops while the API says there is more", () => {
    const [out] = runCode(code(CHECK), {
      answer: answer({ more: true, recipient: "someone@example.com" }),
    });
    expect(out.json).toEqual({
      runAt: "2026-12-19T06:05",
      batch: 2,
      more: true,
      stoppedAtLimit: false,
      attention: false,
      lastBatch: { number: 1, state: "started", ...COUNTS },
    });
    expect(JSON.stringify(out.json)).not.toMatch(/example\.com|1111/);
  });

  it("flags e-mails that will not be sent automatically", () => {
    for (const name of ["emailsFailed", "emailsDeadLettered", "emailsUnknown", "emailsClaimLost"]) {
      const [out] = runCode(code(CHECK), { answer: answer({ counts: { ...COUNTS, [name]: 1 } }) });
      expect(out.json.attention, name).toBe(true);
    }
    const [retrying] = runCode(code(CHECK), {
      answer: answer({ counts: { ...COUNTS, emailsRetrying: 3 } }),
    });
    expect(retrying.json.attention).toBe(false);
  });

  it("accepts a replayed batch (state done: only the stored queue counts)", () => {
    const [out] = runCode(code(CHECK), {
      answer: answer({ state: "done", counts: { checked: 2, queued: 2 } }),
    });
    expect(out.json).toMatchObject({
      more: false,
      attention: false,
      lastBatch: { state: "done", checked: 2, queued: 2, emailsSent: 0 },
    });
  });

  it("stops after 10 batches", () => {
    const [out] = runCode(code(CHECK), { answer: answer({ more: true }), runIndex: 9 });
    expect(out.json).toMatchObject({ more: false, stoppedAtLimit: true });
  });

  it.each([
    ["an error answer", { error: { code: "not_found" } }],
    ["another job", answer({ job: "overdue-training" })],
    ["no queue counts", answer({ counts: { emailsSent: 1 } })],
    ["a bad send count", answer({ counts: { ...COUNTS, emailsSent: -1 } })],
    ["a count that is not a number", answer({ counts: { ...COUNTS, queued: "2" } })],
  ])("fails the run on %s", (_, bad) => {
    expect(() => runCode(code(CHECK), { answer: bad })).toThrow("unexpected_answer");
  });

  it("the code does no network, database, file or environment work", () => {
    for (const name of [START, CHECK]) {
      expect(code(name)).not.toMatch(/require\(|import |fetch\(|\$env|process\.|postgres|\$http/);
    }
  });
});
