import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { codeOf, evaluate, loadWorkflow, next, nodeNamed, runCode } from "./n8n-workflow";

/**
 * Stage 15.9: the error workflow (design 4.5, layer 3). Every CredentialTrack workflow names it in
 * settings.errorWorkflow. It reports two codes to POST /automation/v1/workflow-errors
 * (app.automation_record_workflow_error: at most 100 per hour) - never a message or node data.
 */
const wf = loadWorkflow("workflow-errors.json");
const TRIGGER = "When a workflow fails";
const REDUCE = "Reduce to two codes";
const HTTP = "POST /automation/v1/workflow-errors";
/** The API's rules for the two fields (src/server/automation/service.ts workflowErrorBody). */
const WORKFLOW_CODE = /^[a-z][a-z0-9_]{0,40}$/;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** The input of an Error Trigger as n8n gives it (execution + workflow). */
const failure = (workflowId: string, error: Record<string, unknown>, lastNodeExecuted: string) => ({
  execution: {
    id: "231",
    url: "http://localhost:5678/workflow/x/executions/231",
    retryOf: null,
    error,
    lastNodeExecuted,
    mode: "trigger",
  },
  workflow: { id: workflowId, name: "CredentialTrack - something" },
});
const reduce = (input: unknown) => runCode(codeOf(wf, REDUCE), { json: input })[0].json;

describe("workflow error reports", () => {
  it("is inactive, keeps no run data and has no error workflow itself", () => {
    expect(wf).toMatchObject({ id: "ctErrorReport001", active: false });
    expect(wf.settings).toMatchObject({
      saveDataSuccessExecution: "none",
      saveDataErrorExecution: "none",
      saveManualExecutions: false,
    });
    expect(wf.settings.errorWorkflow).toBeUndefined();
    expect(nodeNamed(wf, TRIGGER).type).toBe("n8n-nodes-base.errorTrigger");
  });

  it("trigger -> reduce -> report; nothing else", () => {
    expect(next(wf, TRIGGER)).toEqual([[REDUCE]]);
    expect(next(wf, REDUCE)).toEqual([[HTTP]]);
    expect(next(wf, HTTP)).toEqual([]);
    expect(wf.nodes).toHaveLength(3);
  });

  it("reports with OAuth2 and safe retries, sending only the two codes", () => {
    const http = nodeNamed(wf, HTTP);
    expect(http).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
    expect(http.parameters).toMatchObject({
      url: "http://host.docker.internal:4010/automation/v1/workflow-errors",
      authentication: "genericCredentialType",
      genericAuthType: "oAuth2Api",
    });
    const body = JSON.parse(
      String(
        evaluate(String(http.parameters.jsonBody), {
          workflow: "webhook_deliveries",
          errorCode: "unexpected_answer",
          extra: "someone@example.com",
        }),
      ),
    );
    expect(body).toEqual({ workflow: "webhook_deliveries", errorCode: "unexpected_answer" });
  });

  it("knows every committed workflow by a code the API accepts", () => {
    const ids = readdirSync(path.join("automation", "n8n", "workflows"))
      .filter((f) => f.endsWith(".json"))
      .map((f) => loadWorkflow(f).id)
      .filter((id) => id !== "ctErrorReport001");
    expect(ids.length).toBeGreaterThanOrEqual(9);
    for (const id of ids) {
      const out = reduce(failure(id, { message: "x" }, "Check the answer"));
      expect(out.workflow, id).not.toBe("unknown_workflow");
      expect(WORKFLOW_CODE.test(String(out.workflow)), id).toBe(true);
    }
    expect(reduce(failure("someOtherFlow01", {}, "x")).workflow).toBe("unknown_workflow");
  });

  it.each([
    // Our own codes, thrown by the check nodes (n8n adds " [line N]").
    [{ message: "unexpected_answer [line 9]" }, "Check the claim", "unexpected_answer"],
    [{ message: "result_not_recorded" }, "Check the result", "result_not_recorded"],
    // A failed Automation API call: only its HTTP status.
    [
      { message: '503 - "{\\"error\\":{\\"code\\":\\"unavailable\\"}}"', httpCode: "503" },
      "POST /automation/v1/jobs/certificate-reminders/run",
      "api_http_503",
    ],
    [
      { message: "409 - busy", status: 409 },
      "POST /automation/v1/jobs/scheduled-reports/run",
      "api_http_409",
    ],
    [
      { message: "connect ECONNREFUSED 192.168.65.254:4010" },
      "POST /automation/v1/webhook-deliveries/claim",
      "api_unreachable",
    ],
    [{ message: "The connection was aborted" }, "GET /automation/v1/health", "api_unreachable"],
    // Anything else: one fixed code; the message is never sent.
    [
      { message: "getaddrinfo ENOTFOUND hooks.customer-a.com (learner someone@example.com)" },
      "Result of the send",
      "workflow_failed",
    ],
    [{}, "", "workflow_failed"],
  ])("%j in %s is reported as %s", (error, node, code) => {
    const out = reduce(failure("ctWebhookSend001", error, node));
    expect(out).toEqual({ workflow: "webhook_deliveries", errorCode: code });
    expect(ERROR_CODE.test(code)).toBe(true);
  });

  it("an empty or odd trigger input still gives two valid codes", () => {
    expect(reduce({})).toEqual({ workflow: "unknown_workflow", errorCode: "workflow_failed" });
    expect(reduce(null)).toEqual({ workflow: "unknown_workflow", errorCode: "workflow_failed" });
  });
});
