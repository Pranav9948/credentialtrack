import type { ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { describe, expect, it, vi } from "vitest";
import { answerQuestion, type FoundPiece, type QuestionStore } from "@/server/assistant/answer";
import {
  BEDROCK_REGION,
  MAX_OUTPUT_TOKENS,
  createBedrockModel,
} from "@/server/assistant/bedrock-model";
import { assistantModelFromEnv } from "@/server/assistant/config";
import {
  INSTRUCTIONS,
  parseReply,
  type AssistantModel,
  type ModelReply,
} from "@/server/assistant/model";
import type { SafeQuestion } from "@/server/assistant/privacy";
import { statementsSupported } from "@/server/assistant/quotes";
import { checkAnswer, checkQuestion } from "@/server/assistant/rules";
import { testModel } from "@/server/assistant/test-model";

/** Stage 14.5 and 14.7: rules, quotes, the engine and Bedrock, without a database or a network. */
const PIECE: FoundPiece = {
  materialId: "m1",
  title: "Hand hygiene",
  page: 3,
  content: "Wet your hands first.\nWash your hands with soap for 20 seconds. Rinse them well.",
};
const GOOD = {
  text: "Wash your hands for 20 seconds.",
  source: "S1",
  quote: "Wash your hands with soap for 20 seconds.",
};

/** Stage 14.6: every result after the model was asked carries the rebuilt question. */
const sent = <T extends object>(answer: T) => ({
  ...answer,
  asked: expect.stringMatching(/\?$/),
  leftOut: expect.any(Array),
});

describe("rules for the question", () => {
  it.each([
    ["patient_data", "Can jane.doe@example.com do this?"],
    ["patient_data", "Patient DOB 01/02/1950, what now?"],
    ["patient_data", "What does the chart say about MRN 123456?"],
    ["patient_data", "How do I wash Mrs Miller?"],
    ["patient_data", "My patient is called Tom"],
    ["patient_data", "His number is 2123 45670 1"],
    ["medical_advice", "Can you diagnose my rash?"],
    ["medical_advice", "Do I have an infection?"],
    ["medical_advice", "What is wrong with him?"],
    ["medical_advice", "My patient has chest pain, what now?"],
    ["medical_advice", "Should I give my patient insulin?"],
    ["medical_advice", "What dose should I give?"],
    ["medical_advice", "How many tablets can I take?"],
    ["medical_advice", "I have a fever. What helps?"],
    ["credential_claim", "Am I certified now?"],
    ["credential_claim", "When does my certificate expire?"],
    ["credential_claim", "Did I pass the assessment?"],
    ["credential_claim", "Is Maria Lopez qualified?"],
    ["credential_claim", "Show me Maria's certificate"],
  ])("refuses (%s): %s", (reason, question) => {
    expect(checkQuestion(question)).toBe(reason);
  });
  it.each([
    "How long should I wash my hands?",
    "What should I do when a patient has a fall?",
    "How much hand gel should I use?",
    "When must gloves be changed?",
    "What are the signs of an infection?",
    "How do I put on sterile gloves?",
    "Which steps come before touching a patient?",
    "What does the material say about wound care?",
    "Do I pass the sterile item by the tip?",
    "What is a certificate of sterilisation?",
    "At which temperature between 36 and 38 degrees?",
  ])("allows: %s", (question) => {
    expect(checkQuestion(question)).toBeNull();
  });
  it("checks the answer too", () => {
    expect(checkAnswer("You probably have a bacterial infection.")).toBe("medical_advice");
    expect(checkAnswer("You should take 20 mg of the medicine.")).toBe("medical_advice");
    expect(checkAnswer("You are now certified.")).toBe("credential_claim");
    expect(checkAnswer("You will receive a certificate.")).toBe("credential_claim");
    expect(checkAnswer("You should wash your hands before you touch a patient.")).toBeNull();
  });
  it("stays fast with the longest question", () => {
    const start = performance.now();
    for (const part of ["my ", "patient ", "1 ", "a@", "Mr ", "should i give "]) {
      checkQuestion(part.repeat(500).slice(0, 500));
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("the check of the quotes", () => {
  const ok = (statement: object, content = PIECE.content) =>
    statementsSupported([{ ...GOOD, ...statement }], new Map([["S1", content]]));
  it("accepts a real quote, whatever the spacing and the kind of quotation marks", () => {
    expect(ok({})).toBe(true);
    expect(ok({ quote: "first. wash your hands with soap for 20 seconds" })).toBe(true);
    const typed = { text: "Don't rush.", quote: "Don’t  rush – ever" };
    expect(ok(typed, "Don't rush - ever.")).toBe(true);
  });
  it("rejects anything that does not stand in that source", () => {
    expect(ok({ quote: "Wash your hands with gel for 20 seconds." })).toBe(false); // other word
    expect(ok({ quote: "Wash your hands ... for 20 seconds." })).toBe(false); // left out
    expect(ok({ quote: "ash your hands with soap" })).toBe(false); // starts inside a word
    expect(ok({ quote: "20 seconds" })).toBe(false); // too short
    expect(ok({ source: "S2" })).toBe(false);
    expect(ok({ text: "Wash your hands for 30 seconds." })).toBe(false); // other number
    expect(statementsSupported([], new Map())).toBe(false);
    const oneBad = [GOOD, { ...GOOD, quote: "Never in the text" }];
    expect(statementsSupported(oneBad, new Map([["S1", PIECE.content]]))).toBe(false);
  });
});

describe("the form of the reply", () => {
  it("accepts only the agreed form", () => {
    expect(parseReply(JSON.stringify({ result: "answer", statements: [GOOD] }))).toEqual({
      kind: "answer",
      statements: [GOOD],
    });
    expect(parseReply('```json\n{"result":"not_found"}\n```')).toEqual({ kind: "not_found" });
    expect(parseReply('{"result":"refuse"}')).toEqual({ kind: "refused" });
    for (const bad of [
      "",
      "Wash your hands.",
      "null",
      '{"result":"answer"}',
      '{"result":"answer","statements":[]}',
      '{"result":"answer","statements":[null]}',
      JSON.stringify({ result: "answer", statements: [{ ...GOOD, quote: 5 }] }),
      JSON.stringify({ result: "answer", statements: Array(9).fill(GOOD) }),
      'Here it is: {"result":"not_found"}',
    ]) {
      expect(parseReply(bad)).toEqual({ kind: "invalid" });
    }
  });
});

describe("one question", () => {
  function setup(
    reply: ModelReply | Error = { kind: "answer", statements: [GOOD] },
    pieces = [PIECE],
  ) {
    const store = {
      start: vi.fn<QuestionStore["start"]>(async () => ({ outcome: "ok", requestId: "r1" })),
      search: vi.fn<QuestionStore["search"]>(async () => pieces),
      finish: vi.fn<QuestionStore["finish"]>(async () => undefined),
    };
    const ask = vi.fn<AssistantModel["ask"]>(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    const log = { warn: vi.fn() };
    const run = (question = "How long do I wash my hands?") =>
      answerQuestion({ store, model: { name: "m", ask }, log }, question);
    return { store, ask, log, run, saved: () => store.finish.mock.calls[0]?.[1] };
  }

  it("answers with the real sources and saves codes and numbers only", async () => {
    const s = setup({ kind: "answer", statements: [GOOD], inputTokens: 900, outputTokens: 60 });
    expect(await s.run()).toEqual({
      kind: "answer",
      statements: [{ text: GOOD.text, quote: GOOD.quote, source: 0 }],
      sources: [{ materialId: "m1", title: "Hand hygiene", page: 3 }],
      asked: "how long do i wash my hands?",
      leftOut: [],
    });
    expect(s.saved()).toEqual({
      result: "answered",
      sourceCount: 1,
      model: "m",
      inputTokens: 900,
      outputTokens: 60,
    });
    // The model gets no id, no link and nothing about the person.
    expect(JSON.stringify(s.ask.mock.calls[0][0])).not.toMatch(/m1|r1/);
  });
  it("shows two pieces of one page as one source", async () => {
    const other = { ...PIECE, page: 4, content: "Dry your hands with a paper towel." };
    const again = { ...PIECE, content: "Turn the tap off with the towel." };
    const statements = [
      GOOD,
      { text: "Dry them.", source: "S2", quote: other.content },
      { text: "Turn off the tap.", source: "S3", quote: again.content },
    ];
    const answer = await setup({ kind: "answer", statements }, [PIECE, other, again]).run();
    expect(answer).toMatchObject({
      sources: [{ page: 3 }, { page: 4 }],
      statements: [{ source: 0 }, { source: 1 }, { source: 0 }],
    });
  });
  it("does not ask the model for a refused question or without sources", async () => {
    const refused = setup();
    const answer = await refused.run("Am I certified now?");
    expect(answer).toEqual({ kind: "refused", reason: "credential_claim" });
    expect(refused.store.search).not.toHaveBeenCalled();
    expect(refused.ask).not.toHaveBeenCalled();
    expect(refused.saved()).toEqual({
      result: "refused",
      reason: "credential_claim",
      sourceCount: 0,
    });

    const empty = setup(undefined, []);
    expect(await empty.run()).toEqual({ kind: "not_found" });
    expect(empty.ask).not.toHaveBeenCalled();
    expect(empty.saved()).toEqual({ result: "not_found", sourceCount: 0 });
  });
  it("stops at the switch and the limits before anything else", async () => {
    for (const [outcome, answer] of [
      ["disabled", { kind: "disabled" }],
      ["user_limit", { kind: "limit", scope: "user" }],
      ["organization_limit", { kind: "limit", scope: "organization" }],
    ] as const) {
      const s = setup();
      s.store.start.mockResolvedValue({ outcome });
      expect(await s.run()).toEqual(answer);
      expect(s.store.search).not.toHaveBeenCalled();
      expect(s.store.finish).not.toHaveBeenCalled();
    }
  });
  it("never shows an answer with an invented quote, source or number", async () => {
    for (const wrong of [
      { quote: "Wash your hands for a full minute." },
      { source: "S9" },
      { text: "Wash your hands for 60 seconds." },
    ]) {
      const s = setup({ kind: "answer", statements: [GOOD, { ...GOOD, ...wrong }] });
      expect(await s.run()).toEqual(sent({ kind: "not_found" }));
      expect(s.saved()).toMatchObject({ result: "refused", reason: "unsupported_answer" });
    }
  });
  it("refuses an answer about the person, even with a real quote", async () => {
    const statements = [{ ...GOOD, text: "You are now certified." }];
    expect(await setup({ kind: "answer", statements }).run()).toEqual(
      sent({
        kind: "refused",
        reason: "credential_claim",
      }),
    );
  });
  it("turns every problem into a short state, without the text in the log", async () => {
    const secret = "patient text in an error";
    const down = setup(new Error(secret));
    expect(await down.run()).toEqual(sent({ kind: "unavailable" }));
    expect(down.saved()).toMatchObject({ result: "failed", reason: "model_unavailable" });
    expect(JSON.stringify(down.log.warn.mock.calls)).not.toContain(secret);

    const invalid = setup({ kind: "invalid" });
    expect(await invalid.run()).toEqual(sent({ kind: "unavailable" }));
    expect(invalid.saved()).toMatchObject({ reason: "invalid_reply" });

    const refused = await setup({ kind: "refused" }).run();
    expect(refused).toEqual(sent({ kind: "refused", reason: "other" }));

    const search = setup();
    search.store.search.mockRejectedValue(new Error(secret));
    expect(await search.run()).toEqual({ kind: "unavailable" });
    expect(search.ask).not.toHaveBeenCalled();

    const unsaved = setup();
    unsaved.store.finish.mockRejectedValue(new Error(secret));
    expect(await unsaved.run()).toMatchObject({ kind: "answer" });
    expect(JSON.stringify(unsaved.log.warn.mock.calls)).not.toContain(secret);
  });
  it("gives up when the model takes too long", async () => {
    const s = setup();
    const ask: AssistantModel["ask"] = (_input, signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    const answer = await answerQuestion(
      { store: s.store, model: { name: "m", ask }, log: s.log, timeoutMs: 20 },
      "How long do I wash my hands?",
    );
    expect(answer).toEqual(sent({ kind: "unavailable" }));
    expect(s.saved()).toMatchObject({ reason: "model_timeout" });
  });
  it("works with the test model from question to source", async () => {
    const s = setup();
    const ask = (q: string) => answerQuestion({ store: s.store, model: testModel, log: s.log }, q);
    expect(await ask("How long should I wash my hands?")).toMatchObject({
      kind: "answer",
      sources: [{ materialId: "m1" }],
    });
    expect(await ask("When is it wet?")).toEqual(sent({ kind: "not_found" }));
  });
});

describe("Amazon Bedrock, simulated", () => {
  const ID = "au.anthropic.claude-haiku-5-5";
  const sources = [{ ref: "S1", text: PIECE.content }];
  const signal = new AbortController().signal;
  function setup(reply: object) {
    const send = vi.fn(async () => reply);
    const model = createBedrockModel(ID, { send } as never);
    return {
      send,
      ask: () => model.ask({ question: 'Say "hi"' as SafeQuestion, sources }, signal),
    };
  }
  const message = (text: string, stopReason = "end_turn") => ({
    stopReason,
    output: { message: { content: [{ reasoningContent: {} }, { text }] } },
    usage: { inputTokens: 10, outputTokens: 5 },
  });

  it("sends instructions and data apart, with a limit, and reads the reply", async () => {
    const s = setup(message(JSON.stringify({ result: "answer", statements: [GOOD] })));
    expect(await s.ask()).toEqual({
      kind: "answer",
      statements: [GOOD],
      inputTokens: 10,
      outputTokens: 5,
    });
    const [command, options] = s.send.mock.calls[0] as unknown as [ConverseCommand, object];
    expect(command.input).toMatchObject({
      modelId: ID,
      system: [{ text: INSTRUCTIONS }],
      inferenceConfig: { maxTokens: MAX_OUTPUT_TOKENS },
    });
    expect(command.input.toolConfig).toBeUndefined();
    const sent = command.input.messages?.[0].content?.[0].text ?? "";
    expect(JSON.parse(sent)).toEqual({ question: 'Say "hi"', sources });
    expect(options).toEqual({ abortSignal: signal });
  });
  it("never uses a refused or cut-off reply", async () => {
    const text = '{"result":"not_found"}';
    for (const [stop, kind] of [
      ["refusal", "refused"],
      ["guardrail_intervened", "refused"],
      ["max_tokens", "invalid"],
    ]) {
      expect(await setup(message(text, stop)).ask()).toMatchObject({ kind });
    }
    expect(await setup({}).ask()).toMatchObject({ kind: "invalid" });
  });
  it("accepts only Australian profiles", () => {
    expect(BEDROCK_REGION).toBe("ap-southeast-2");
    for (const id of [
      "global.anthropic.claude-haiku-5-5",
      "us.anthropic.claude-haiku-5-5",
      "anthropic.claude-haiku-5-5",
      "au.other.model",
      "",
    ]) {
      expect(() => createBedrockModel(id)).toThrow("Australian");
    }
  });
  it("chooses the model by setting, and refuses the test model in production", () => {
    const test = { ASSISTANT_MODEL: "test" };
    expect(assistantModelFromEnv({})).toBeNull();
    expect(assistantModelFromEnv(test)).toBe(testModel);
    expect(() => assistantModelFromEnv({ ...test, NODE_ENV: "production" })).toThrow("production");
    // Stage 14.7: never in tests (the gate: tests/assistant/bedrock.test.ts).
    const bedrock = { ASSISTANT_MODEL: "bedrock", ASSISTANT_MODEL_ID: ID };
    expect(() => assistantModelFromEnv(bedrock)).toThrow("ASSISTANT_BEDROCK_ALLOWED");
    expect(() => assistantModelFromEnv({ ASSISTANT_MODEL: "openai" })).toThrow("empty");
  });
});
