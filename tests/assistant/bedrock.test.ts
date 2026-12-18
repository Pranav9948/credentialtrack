import type { ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerQuestion, type FoundPiece, type QuestionStore } from "@/server/assistant/answer";
import {
  BEDROCK_ERROR_CODES,
  BEDROCK_SWITCH,
  BEDROCK_SWITCH_VALUE,
  BedrockCallError,
  MAX_REQUESTS,
  bedrockBlockedReason,
  bedrockErrorCode,
  createBedrockModel,
} from "@/server/assistant/bedrock-model";
import { assistantModelFromEnv, currentAssistantModel } from "@/server/assistant/config";
import { MAX_SOURCES, type SourcePiece } from "@/server/assistant/model";
import type { SafeQuestion } from "@/server/assistant/privacy";
import { testModel } from "@/server/assistant/test-model";

/**
 * Stage 14.7: Amazon Bedrock, simulated. Every client here is a fake `send`; no test creates a
 * real AWS client, and the gate below makes sure none could.
 */
const ID = "au.anthropic.claude-haiku-5-5";
const ON_AWS = {
  ASSISTANT_MODEL: "bedrock",
  ASSISTANT_MODEL_ID: ID,
  [BEDROCK_SWITCH]: BEDROCK_SWITCH_VALUE,
  NODE_ENV: "production",
  AWS_EXECUTION_ENV: "AWS_ECS_FARGATE",
};
const SOURCES: SourcePiece[] = [
  { ref: "S1", text: "Wash your hands with soap for 20 seconds. Rinse them well." },
];
const QUESTION = "how long do i wash my hands?" as SafeQuestion;
const GOOD = {
  text: "Wash your hands for 20 seconds.",
  source: "S1",
  quote: "Wash your hands with soap for 20 seconds.",
};
const reply = (text: string, stopReason = "end_turn") => ({
  stopReason,
  output: { message: { content: [{ reasoningContent: {} }, { text }] } },
  usage: { inputTokens: 10, outputTokens: 5 },
});
const ANSWER = reply(JSON.stringify({ result: "answer", statements: [GOOD] }));

/** An error as the AWS SDK throws it: a name, a status, and a message that may repeat the input. */
function awsError(name: string, status?: number, code?: string) {
  const error = new Error(`${name}: could not process "${SOURCES[0].text}" for ${QUESTION}`);
  error.name = name;
  return Object.assign(error, { $metadata: { httpStatusCode: status }, code });
}

function bedrock(...steps: (object | Error)[]) {
  const send = vi.fn<(command: ConverseCommand, options?: object) => Promise<object>>(async () => {
    const next = steps.shift();
    if (next instanceof Error) throw next;
    return next ?? ANSWER;
  });
  const model = createBedrockModel(ID, { send } as never, { retryDelayMs: 1 });
  const ask = (signal = new AbortController().signal, sources = SOURCES) =>
    model.ask({ question: QUESTION, sources }, signal);
  return { send, model, ask };
}

afterEach(() => vi.unstubAllEnvs());

describe("the gate in front of Amazon Bedrock", () => {
  it("is open only on AWS, in a production build, with the explicit switch", () => {
    expect(bedrockBlockedReason(ON_AWS)).toBeNull();
    expect(
      bedrockBlockedReason({
        ...ON_AWS,
        AWS_EXECUTION_ENV: "",
        ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/x",
      }),
    ).toBeNull();
    expect(
      bedrockBlockedReason({ ...ON_AWS, AWS_EXECUTION_ENV: "AWS_Lambda_nodejs22.x" }),
    ).toBeNull();
  });
  it.each([
    ["tests", { ...ON_AWS, VITEST: "true" }, "never used in tests"],
    ["NODE_ENV test", { ...ON_AWS, NODE_ENV: "test" }, "never used in tests"],
    ["development server", { ...ON_AWS, NODE_ENV: "development" }, "production build"],
    ["no NODE_ENV", { ...ON_AWS, NODE_ENV: undefined }, "production build"],
    ["local production build", { ...ON_AWS, AWS_EXECUTION_ENV: undefined }, "only on AWS"],
    ["blank AWS marker", { ...ON_AWS, AWS_EXECUTION_ENV: "  " }, "only on AWS"],
    ["no switch", { ...ON_AWS, [BEDROCK_SWITCH]: undefined }, BEDROCK_SWITCH],
    ["switch set to true", { ...ON_AWS, [BEDROCK_SWITCH]: "true" }, BEDROCK_SWITCH],
    ["switch set to yes", { ...ON_AWS, [BEDROCK_SWITCH]: "yes" }, BEDROCK_SWITCH],
  ])("is closed: %s", (_name, env, message) => {
    expect(bedrockBlockedReason(env)).toContain(message);
    expect(() => assistantModelFromEnv(env)).toThrow(message);
  });
  it("cannot be opened from a test, even with every setting right", () => {
    // The settings pass, but the real client is made only after a second check of the real
    // environment of this process, which is a test.
    expect(() => assistantModelFromEnv(ON_AWS)).toThrow("never used in tests");
    expect(() => createBedrockModel(ID)).toThrow("never used in tests");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");
    // Still closed on this computer: no switch and no AWS marker.
    expect(() => createBedrockModel(ID)).toThrow(BEDROCK_SWITCH);
  });
  it("keeps the test model and refuses it in production", () => {
    expect(assistantModelFromEnv({ ASSISTANT_MODEL: "test" })).toBe(testModel);
    expect(() =>
      assistantModelFromEnv({ ASSISTANT_MODEL: "test", NODE_ENV: "production" }),
    ).toThrow("production");
    expect(assistantModelFromEnv({})).toBeNull();
    expect(assistantModelFromEnv({ ASSISTANT_MODEL: " " })).toBeNull();
    expect(() => assistantModelFromEnv({ ASSISTANT_MODEL: "Bedrock" })).toThrow("empty");
  });
  it("accepts only Australian profiles, before any client is made", () => {
    for (const id of [
      "",
      "global.anthropic.claude-haiku-5-5",
      "us.anthropic.claude-haiku-5-5",
      "anthropic.claude-haiku-5-5",
      "au.amazon.nova-pro",
      "au.anthropic.claude-x\nother",
    ]) {
      const send = vi.fn();
      expect(() => createBedrockModel(id, { send } as never)).toThrow("Australian");
      expect(send).not.toHaveBeenCalled();
    }
  });
  it("makes the model once and again only after a change of settings", () => {
    const a = currentAssistantModel({ ASSISTANT_MODEL: "test" });
    expect(currentAssistantModel({ ASSISTANT_MODEL: "test" })).toBe(a);
    expect(currentAssistantModel({})).toBeNull();
    expect(() => currentAssistantModel(ON_AWS)).toThrow("never used in tests");
    // A wrong setting is not kept: it fails again.
    expect(() => currentAssistantModel(ON_AWS)).toThrow("never used in tests");
  });
});

describe("one call to Amazon Bedrock, simulated", () => {
  it("sends only the rebuilt question and the approved text, with limits and the time signal", async () => {
    const b = bedrock();
    const signal = new AbortController().signal;
    expect(await b.ask(signal)).toEqual({
      kind: "answer",
      statements: [GOOD],
      inputTokens: 10,
      outputTokens: 5,
    });
    expect(b.send).toHaveBeenCalledTimes(1);
    const [command, options] = b.send.mock.calls[0];
    expect(options).toEqual({ abortSignal: signal });
    const body = JSON.parse(command.input.messages?.[0].content?.[0].text ?? "");
    expect(body).toEqual({ question: QUESTION, sources: SOURCES });
    expect(Object.keys(command.input).sort()).toEqual(
      ["additionalModelRequestFields", "inferenceConfig", "messages", "modelId", "system"].sort(),
    );
  });
  it("refuses more sources than the search may give, and none at all", async () => {
    const many = Array.from({ length: MAX_SOURCES + 1 }, (_, i) => ({
      ref: `S${i + 1}`,
      text: "x",
    }));
    for (const sources of [many, []]) {
      const b = bedrock();
      await expect(b.ask(undefined, sources)).rejects.toMatchObject({ code: "bad_request" });
      expect(b.send).not.toHaveBeenCalled();
    }
  });
  it.each([
    ["ThrottlingException", 429, "throttled"],
    ["ServiceUnavailableException", 503, "service_unavailable"],
    ["InternalServerException", 500, "service_unavailable"],
    ["ModelNotReadyException", 429, "model_not_ready"],
    ["SomethingNew", 502, "service_unavailable"],
    ["Error", undefined, "network", "ECONNRESET"],
  ])("tries once more after a short problem: %s", async (name, status, code, netCode?: string) => {
    expect(bedrockErrorCode(awsError(name, status, netCode))).toBe(code);
    const ok = bedrock(awsError(name, status, netCode));
    expect(await ok.ask()).toMatchObject({ kind: "answer" });
    expect(ok.send).toHaveBeenCalledTimes(2);

    const twice = bedrock(awsError(name, status, netCode), awsError(name, status, netCode));
    await expect(twice.ask()).rejects.toMatchObject({
      name: "BedrockCallError",
      code,
      attempts: 2,
    });
    expect(twice.send).toHaveBeenCalledTimes(MAX_REQUESTS);
  });
  it.each([
    ["AccessDeniedException", 403, "access_denied"],
    ["UnrecognizedClientException", 403, "access_denied"],
    ["CredentialsProviderError", undefined, "credentials_missing"],
    ["ExpiredTokenException", 403, "credentials_missing"],
    ["ResourceNotFoundException", 404, "model_not_found"],
    ["ValidationException", 400, "bad_request"],
    ["ModelTimeoutException", 408, "timeout"],
    ["Weird", 400, "unknown"],
  ])("never repeats after %s", async (name, status, code) => {
    const b = bedrock(awsError(name, status));
    const error = await b.ask().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BedrockCallError);
    expect(error).toMatchObject({ code, attempts: 1 });
    expect(b.send).toHaveBeenCalledTimes(1);
    // The service's message (with the sent text) is gone.
    expect(JSON.stringify({ ...(error as object), message: (error as Error).message })).not.toMatch(
      /soap|wash/i,
    );
  });
  it("gives up at the time limit, also while waiting to repeat", async () => {
    const slow = vi.fn(
      (_c: ConverseCommand, o?: { abortSignal?: AbortSignal }) =>
        new Promise((_r, reject) =>
          o?.abortSignal?.addEventListener("abort", () => reject(awsError("AbortError"))),
        ),
    );
    const model = createBedrockModel(ID, { send: slow } as never);
    const error = await model
      .ask({ question: QUESTION, sources: SOURCES }, AbortSignal.timeout(20))
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "timeout", attempts: 1 });
    expect(slow).toHaveBeenCalledTimes(1);

    const send = vi.fn(async () => {
      throw awsError("ThrottlingException", 429);
    });
    const waiting = createBedrockModel(ID, { send } as never, { retryDelayMs: 5_000 });
    const started = Date.now();
    const late = await waiting
      .ask({ question: QUESTION, sources: SOURCES }, AbortSignal.timeout(30))
      .catch((e: unknown) => e);
    expect(late).toMatchObject({ code: "timeout", attempts: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(2_000);

    const gone = bedrock();
    const aborted = AbortSignal.abort();
    await expect(gone.ask(aborted)).rejects.toMatchObject({ code: "timeout" });
  });
  it.each([
    ["not JSON", reply("The answer is 20 seconds.")],
    ["JSON in other words", reply('Here: {"result":"answer"}')],
    ["no statements", reply('{"result":"answer","statements":[]}')],
    [
      "statement without a quote",
      reply(JSON.stringify({ result: "answer", statements: [{ text: "x", source: "S1" }] })),
    ],
    ["unknown result", reply('{"result":"maybe"}')],
    ["a list", reply("[]")],
    [
      "cut off at the limit",
      reply(JSON.stringify({ result: "answer", statements: [GOOD] }), "max_tokens"),
    ],
    ["stopped for a tool", reply("{}", "tool_use")],
    ["no output", { stopReason: "end_turn" }],
    ["no content", { stopReason: "end_turn", output: { message: {} } }],
    ["content not a list", { stopReason: "end_turn", output: { message: { content: "x" } } }],
    ["empty reply", {}],
  ])("treats a malformed reply as invalid: %s", async (_name, raw) => {
    expect(await bedrock(raw).ask()).toMatchObject({ kind: "invalid" });
  });
  it("reads a reply split into several text blocks, and refusals of the service", async () => {
    const json = JSON.stringify({ result: "answer", statements: [GOOD] });
    const split = {
      stopReason: "end_turn",
      output: { message: { content: [{ text: json.slice(0, 20) }, { text: json.slice(20) }] } },
    };
    expect(await bedrock(split).ask()).toMatchObject({ kind: "answer" });
    for (const stop of ["refusal", "content_filtered", "guardrail_intervened"]) {
      expect(await bedrock(reply(json, stop)).ask()).toMatchObject({ kind: "refused" });
    }
    expect(await bedrock(reply('```json\n{"result":"not_found"}\n```')).ask()).toMatchObject({
      kind: "not_found",
    });
  });
});

describe("the whole question with a simulated Amazon Bedrock", () => {
  const PIECES: FoundPiece[] = [
    {
      materialId: "11111111-1111-4111-8111-111111111111",
      title: "Hand hygiene guide",
      page: 3,
      content: SOURCES[0].text,
    },
    {
      materialId: "22222222-2222-4222-8222-222222222222",
      title: "Glove policy",
      page: 1,
      content: "Change gloves between patients and wash your hands.",
    },
  ];
  function run(question: string, ...steps: (object | Error)[]) {
    const store = {
      start: vi.fn<QuestionStore["start"]>(async () => ({ outcome: "ok", requestId: "r1" })),
      search: vi.fn<QuestionStore["search"]>(async () => PIECES),
      finish: vi.fn<QuestionStore["finish"]>(async () => undefined),
    };
    const b = bedrock(...steps);
    const lines: unknown[] = [];
    const log = { warn: (...a: unknown[]) => void lines.push(a) };
    const done = answerQuestion({ store, model: b.model, log }, question);
    return {
      done,
      store,
      send: b.send,
      log: () => JSON.stringify(lines),
      saved: () => store.finish.mock.calls[0]?.[1],
    };
  }

  it("never sends the original question, a title, an id or a page", async () => {
    // A name is refused before the model (personal information); everyday words are left out.
    const priya = run("My colleague Priya asked: how long do I wash my hands?");
    expect(await priya.done).toMatchObject({ kind: "refused", reason: "personal_data" });
    expect(priya.send).not.toHaveBeenCalled();
    const original = "Is it dangerous to share gloves when I wash my hands?";
    const r = run(original);
    const answer = await r.done;
    expect(answer).toMatchObject({
      kind: "answer",
      sources: [{ title: "Hand hygiene guide", page: 3 }],
      leftOut: expect.arrayContaining(["dangerous", "share"]),
    });
    const sent = r.send.mock.calls[0][0].input.messages?.[0].content?.[0].text ?? "";
    const body = JSON.parse(sent) as { question: string; sources: SourcePiece[] };
    expect(sent).not.toContain(original);
    expect(sent.toLowerCase()).not.toContain(original.toLowerCase());
    for (const word of (answer as { leftOut: string[] }).leftOut) {
      expect(body.question.split(/\W+/)).not.toContain(word);
    }
    expect(sent).not.toMatch(/Hand hygiene guide|Glove policy|1111|2222|"page"|materialId/);
    expect(body.sources).toEqual([
      { ref: "S1", text: PIECES[0].content },
      { ref: "S2", text: PIECES[1].content },
    ]);
    expect((answer as { asked: string }).asked).toBe(body.question);
  });
  it("sends nothing for a question that is refused before the model", async () => {
    for (const question of [
      "Can you diagnose my rash?",
      "Can jane.doe@example.com do this?",
      "Am I certified now?",
    ]) {
      const r = run(question);
      expect(await r.done).toMatchObject({ kind: "refused" });
      expect(r.send).not.toHaveBeenCalled();
    }
  });
  it("rejects an answer whose quote is not in the approved text", async () => {
    const invented = { ...GOOD, quote: "Wash your hands for two full minutes." };
    const r = run(
      "How long do I wash my hands?",
      reply(JSON.stringify({ result: "answer", statements: [invented] })),
    );
    // Shown as "not found" to the reader, saved as an unsupported answer (Stage 14.5).
    expect(await r.done).toMatchObject({ kind: "not_found" });
    expect(r.saved()).toMatchObject({ result: "refused", reason: "unsupported_answer" });
  });
  it("a failed or slow model gives 'not available', is saved as a failure, and logs only codes", async () => {
    const throttled = run(
      "How long do I wash my hands?",
      awsError("ThrottlingException", 429),
      awsError("ThrottlingException", 429),
    );
    expect(await throttled.done).toMatchObject({ kind: "unavailable" });
    expect(throttled.send).toHaveBeenCalledTimes(2);
    expect(throttled.saved()).toMatchObject({
      result: "failed",
      reason: "model_unavailable",
      model: ID,
    });
    expect(throttled.log()).toContain('"errorCode":"throttled"');
    expect(throttled.log()).toContain('"attempts":2');

    const denied = run("How long do I wash my hands?", awsError("AccessDeniedException", 403));
    expect(await denied.done).toMatchObject({ kind: "unavailable" });
    expect(denied.send).toHaveBeenCalledTimes(1);
    expect(denied.log()).toContain('"errorCode":"access_denied"');

    const malformed = run("How long do I wash my hands?", reply("no json"));
    expect(await malformed.done).toMatchObject({ kind: "unavailable" });
    expect(malformed.saved()).toMatchObject({ result: "failed", reason: "invalid_reply" });

    for (const r of [throttled, denied, malformed]) {
      const everything = r.log() + JSON.stringify(r.store.finish.mock.calls);
      expect(everything).not.toMatch(/wash|soap|gloves|hand hygiene|glove policy/i);
    }
  });
  it("lists only safe error codes, and logs any other code as unknown", async () => {
    for (const code of BEDROCK_ERROR_CODES) expect(code).toMatch(/^[a-z_]{3,30}$/);
    const store = {
      start: vi.fn<QuestionStore["start"]>(async () => ({ outcome: "ok", requestId: "r1" })),
      search: vi.fn<QuestionStore["search"]>(async () => PIECES),
      finish: vi.fn<QuestionStore["finish"]>(async () => undefined),
    };
    const forged = new BedrockCallError("wash your hands with soap" as never, 1.5);
    const warn = vi.fn();
    const model = { name: ID, ask: async () => Promise.reject(forged) };
    await answerQuestion({ store, model, log: { warn } }, "How long do I wash my hands?");
    expect(warn.mock.calls[0][0]).toMatchObject({ errorCode: "unknown", attempts: 0 });
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/soap/);
  });
});

describe("only one place can reach Amazon Bedrock", () => {
  it("no other file makes a Bedrock client or sends a Bedrock command", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mts)$/.test(name)) files.push(path);
      }
    };
    for (const dir of ["src", "scripts"]) walk(dir);
    const using = files
      .filter((f) =>
        /client-bedrock|BedrockRuntimeClient|ConverseCommand|InvokeModel/.test(
          readFileSync(f, "utf8"),
        ),
      )
      .map((f) => f.replace(/\\/g, "/"));
    expect(using).toEqual(["src/server/assistant/bedrock-model.ts"]);
    const adapter = readFileSync("src/server/assistant/bedrock-model.ts", "utf8");
    // Exactly one client, made only after the gate, with the SDK's repeats switched off.
    expect(adapter.match(/new BedrockRuntimeClient\(/g)).toHaveLength(1);
    expect(adapter).toMatch(/const blocked = bedrockBlockedReason\(\);\s+if \(blocked\) throw/);
    expect(adapter).toMatch(/maxAttempts: 1/);
  });
});
