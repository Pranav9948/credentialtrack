import { describe, expect, it } from "vitest";
import { AUTOMATION_JOBS } from "@/server/automation/routes";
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
 * Stage 15.9: the certificate expiry workflow. It runs two EXISTING jobs of the Automation API in
 * order (migration 0060 grants both to the automation role): certificate-expiry-flags
 * (app.flag_certificate_expiry) and certificate-reminders (app.create_due_reminders). Who gets a
 * reminder, and that nobody gets one twice, is decided and tested in the database.
 */
const wf = loadWorkflow("certificate-reminders.json");
const START = "Start: today's run";
const FLAGS = "POST /automation/v1/jobs/certificate-expiry-flags/run";
const CHECK_FLAGS = "Check the flags answer";
const MORE_FLAGS = "More flags?";
const START_REM = "Start: reminders";
const REM = "POST /automation/v1/jobs/certificate-reminders/run";
const CHECK_REM = "Check the reminders answer";
const MORE_REM = "More reminders?";

// The counts each job really answers: the database columns as the store turns them into counts.
const FLAG_COUNTS = toJobBatch("certificate-expiry-flags", 500, {
  flagged: 3,
  expiring_90: 1,
  expiring_60: 1,
  expiring_30: 0,
  expired: 1,
}).counts;
const REMINDER_COUNTS = toJobBatch("certificate-reminders", 500, {
  checked: 4,
  created: 3,
  certificate_expiry: 2,
  cohort_ending: 1,
  skipped: 1,
}).counts;

describe("certificate expiry workflow", () => {
  it("is inactive, runs daily at 05:45 UTC or by hand, and reports failures", () => {
    expect(wf).toMatchObject({ id: "ctCertReminder01", active: false });
    expect(wf.settings).toMatchObject({
      timezone: "UTC",
      saveDataSuccessExecution: "none",
      errorWorkflow: "ctErrorReport001",
    });
    expect(nodeNamed(wf, "Every day 05:45 UTC").parameters).toEqual({
      rule: { interval: [{ field: "cronExpression", expression: "45 5 * * *" }] },
    });
    expect(nodeNamed(wf, "Run by hand").type).toBe("n8n-nodes-base.manualTrigger");
  });

  it("flags first (looping while there is more), then reminders (looping); nothing else", () => {
    expect(next(wf, "Run by hand")).toEqual([[START]]);
    expect(next(wf, "Every day 05:45 UTC")).toEqual([[START]]);
    expect(next(wf, START)).toEqual([[FLAGS]]);
    expect(next(wf, FLAGS)).toEqual([[CHECK_FLAGS]]);
    expect(next(wf, CHECK_FLAGS)).toEqual([[MORE_FLAGS]]);
    expect(next(wf, MORE_FLAGS)).toEqual([[FLAGS], [START_REM]]);
    expect(next(wf, START_REM)).toEqual([[REM]]);
    expect(next(wf, REM)).toEqual([[CHECK_REM]]);
    expect(next(wf, CHECK_REM)).toEqual([[MORE_REM]]);
    expect(next(wf, MORE_REM)).toEqual([[REM], []]);
    expect(wf.nodes).toHaveLength(10);
  });

  it.each([
    [FLAGS, "certificate-expiry-flags"],
    [REM, "certificate-reminders"],
  ] as const)("%s: OAuth2, a per-day-and-batch key, safe retries", (name, job) => {
    expect(AUTOMATION_JOBS[job]).toBeDefined();
    const http = nodeNamed(wf, name);
    expect(http).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
    expect(http.parameters).toMatchObject({
      method: "POST",
      url: `http://host.docker.internal:4010/automation/v1/jobs/${job}/run`,
      authentication: "genericCredentialType",
      genericAuthType: "oAuth2Api",
      specifyBody: "json",
    });
    expect(JSON.parse(String(http.parameters.jsonBody))).toEqual({ batchSize: 500 });
    const [header] = httpHeaders(http);
    expect(header).toEqual({
      name: "Idempotency-Key",
      value: `=${job}:{{ $json.runDate }}:{{ $json.batch }}`,
    });
    for (const batch of [1, 20, 21]) {
      const key = render(header.value, { runDate: "2026-12-19", batch });
      expect(IDEMPOTENCY_KEY.test(key), key).toBe(true);
    }
  });

  it("the start node: today's UTC date and batch 1", () => {
    const [start] = runCode(codeOf(wf, START));
    expect(start.json).toEqual({ runDate: new Date().toISOString().slice(0, 10), batch: 1 });
  });

  it("flags: next batch while there is more; stops after 20 batches", () => {
    const check = codeOf(wf, CHECK_FLAGS);
    const answer = (more: boolean, state = "started") => ({
      job: "certificate-expiry-flags",
      runId: "r",
      state,
      counts: FLAG_COUNTS,
      more,
    });
    const nodes = { [START]: { runDate: "2026-12-19", batch: 1 } };
    expect(runCode(check, { json: answer(true), nodes })[0].json).toEqual({
      runDate: "2026-12-19",
      batch: 2,
      more: true,
      stoppedAtLimit: false,
      lastBatch: { number: 1, state: "started", ...FLAG_COUNTS },
    });
    expect(
      runCode(check, { json: answer(false, "done"), nodes, runIndex: 3 })[0].json,
    ).toMatchObject({ batch: 5, more: false, stoppedAtLimit: false });
    expect(runCode(check, { json: answer(true), nodes, runIndex: 19 })[0].json).toMatchObject({
      more: false,
      stoppedAtLimit: true,
    });
  });

  it("reminders start with batch 1 on the same day, after the flags", () => {
    const [out] = runCode(codeOf(wf, START_REM), {
      json: { runDate: "2026-12-19", batch: 4, more: false, lastBatch: {} },
    });
    expect(out.json).toEqual({ runDate: "2026-12-19", batch: 1 });
    expect(() => runCode(codeOf(wf, START_REM), { json: { runDate: "x" } })).toThrow(
      "unexpected_answer",
    );
  });

  it("reminders: keeps counts only and loops while there is more", () => {
    const [out] = runCode(codeOf(wf, CHECK_REM), {
      json: {
        job: "certificate-reminders",
        runId: "r",
        state: "started",
        counts: REMINDER_COUNTS,
        more: true,
      },
      nodes: { [START_REM]: { runDate: "2026-12-19", batch: 1 } },
    });
    expect(out.json).toEqual({
      runDate: "2026-12-19",
      batch: 2,
      more: true,
      stoppedAtLimit: false,
      lastBatch: {
        number: 1,
        state: "started",
        checked: 4,
        created: 3,
        certificateExpiry: 2,
        cohortEnding: 1,
        skipped: 1,
      },
    });
  });

  it.each([
    ["another job", CHECK_FLAGS, { job: "certificate-reminders", state: "started" }],
    ["another job", CHECK_REM, { job: "certificate-expiry-flags", state: "started" }],
    ["an unknown state", CHECK_FLAGS, { job: "certificate-expiry-flags", state: "running" }],
    ["a missing count", CHECK_REM, { job: "certificate-reminders", state: "done", counts: {} }],
    [
      "a negative count",
      CHECK_FLAGS,
      { job: "certificate-expiry-flags", state: "done", counts: { ...FLAG_COUNTS, flagged: -1 } },
    ],
    ["an error answer", CHECK_REM, { error: { code: "busy" } }],
  ])("refuses %s (%s)", (_, name, answer) => {
    const nodes = {
      [START]: { runDate: "2026-12-19", batch: 1 },
      [START_REM]: { runDate: "2026-12-19", batch: 1 },
    };
    const counts = name === CHECK_FLAGS ? FLAG_COUNTS : REMINDER_COUNTS;
    expect(() => runCode(codeOf(wf, name), { json: { counts, ...answer }, nodes })).toThrow(
      "unexpected_answer",
    );
  });

  it("nothing but counts leaves the check nodes (no ids, names or tokens)", () => {
    const [out] = runCode(codeOf(wf, CHECK_REM), {
      json: {
        job: "certificate-reminders",
        runId: "secret-run-id",
        state: "done",
        counts: { ...REMINDER_COUNTS, extra: 1 },
        more: false,
        learner: "someone@example.com",
      },
      nodes: { [START_REM]: { runDate: "2026-12-19", batch: 1 } },
    });
    expect(JSON.stringify(out)).not.toMatch(/secret-run-id|example\.com|extra/);
  });
});
