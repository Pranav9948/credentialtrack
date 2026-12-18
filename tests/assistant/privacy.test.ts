import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerQuestion, type QuestionStore } from "@/server/assistant/answer";
import { createBedrockModel } from "@/server/assistant/bedrock-model";
import { COMMON_WORDS, GRAMMAR_WORDS } from "@/server/assistant/common-words";
import type { AssistantModel } from "@/server/assistant/model";
import { releaseQuestion, screenQuestion, searchWords } from "@/server/assistant/privacy";
import { captureLogs, logger } from "@/server/log/logger";
import { SENSITIVE, TRAINING_TEXT } from "./sensitive-questions";

/** The privacy screening (A4), without a database, a network or real persons: all data invented. */
function screen(question: string, texts = [TRAINING_TEXT]) {
  const screened = screenQuestion(question);
  return screened.ok ? releaseQuestion(screened.question, texts) : screened;
}
const refusal = (question: string, texts?: string[]) => {
  const result = screen(question, texts);
  return result.ok ? null : result.reason;
};
const sentFor = (question: string) => {
  const result = screen(question);
  return result.ok ? result.question : null;
};

describe("normal questions: a new sentence is built", () => {
  it.each([
    ["How long should I wash my hands?", "how long should i wash my hands?"],
    ["What does PPE mean?", "what does PPE mean?"],
    ["What's hand hygiene?", "what is hand hygiene?"],
    ["How do I record a fall?", "how do i record a fall?"],
    ["How do I protect myself against infections?", "how do i protect against infection?"],
    ["What is Panadol?", "what is Panadol?"],
    ["what is panadol", "what is Panadol?"],
    ["How does hepatitis B spread?", "how does Hepatitis B spreads?"],
    [
      "How can I help a person with Parkinson disease?",
      "how can i help a person with Parkinson disease?",
    ],
    ["Hello. Which patients can fall?", "which patients can fall?"],
    // A "not" never gets lost.
    ["What shouldn't I do with gloves?", "what should not i do with gloves?"],
    ["Can’t I wash without soap?", "can not i wash without soap?"],
  ])("%s -> %s", (question, sent) => {
    expect(sentFor(question)).toBe(sent);
  });
  it("tells which everyday words were left out", () => {
    expect(screen("Is it dangerous to share gloves?")).toEqual({
      ok: true,
      question: "is it to gloves?",
      leftOut: ["dangerous", "share"],
    });
  });
});

describe("sensitive questions are refused", () => {
  for (const [group, questions] of Object.entries(SENSITIVE)) {
    it.each(questions)(`${group}: %s`, (question) => {
      expect(refusal(question)).not.toBeNull();
    });
  }
  it.each([
    ["personal_data", "My patient has an infection. How do I wash?"],
    ["personal_data", "Patient born 01/02/1950: which gloves?"],
    ["personal_data", "Call 0400 123 456 about gloves?"],
    ["personal_data", "Can ｊａｎｅ＠ｅｘａｍｐｌｅ．ｃｏｍ wash?"],
    ["personal_data", "My patient has an infection?"],
    ["secret", "My password is sunshine, is it safe?"],
    ["secret", "Is AKIAIOSFODNN7EXAMPLE a good key?"],
    ["confidential", "Our biggest customer wants gloves, why?"],
    ["confidential", "Staff will stop using gloves next week, why?"],
    ["not_checkable", "Does Anna wash hands?"],
    ["not_checkable", "Is Tr0ub4dor safe?"],
    ["not_checkable", "Is 5 enough for hands?"], // a number that is not in the text
    ["not_checkable", "Gloves are too expensive."], // tells, does not ask
    ["not_checkable", "Does j o h n wear gloves?"],
    ["not_checkable", ""],
    ["not_checkable", "How long?"], // nothing from the text
    ["not_checkable", "How? Why? When hands?"],
    ["not_checkable", "how ".repeat(41) + "hands?"],
    ["not_checkable", "How do I wash hands? 🙂"],
    ["not_checkable", "How do I wash h​ands?"],
    ["not_checkable", "How do I wаsh hands?"], // a Cyrillic "а"
    ["not_checkable", "Is <b>soap</b> good?"],
    ["not_checkable", "x".repeat(100_000)],
  ])("%s: %s", (reason, question) => {
    expect(refusal(question)).toBe(reason);
  });
  it("names the words that could not be checked", () => {
    expect(screen("Does Anna wash hands with Dettol?")).toEqual({
      ok: false,
      reason: "not_checkable",
      words: ["Anna", "Dettol"],
    });
  });
  it("stays fast with hostile text", () => {
    const start = performance.now();
    for (const part of ["my ", "i have a ", "1 ", "1-", "a@", "a1", "i am ", "this big ", "'"]) {
      refusal(part.repeat(600).slice(0, 600));
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("whatever passes holds only grammar and words of the approved text", () => {
  const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const approved = new Set(words(TRAINING_TEXT).map((w) => w.toLowerCase()));

  it("for 20,000 random mixes of harmless and sensitive words", () => {
    // A fixed row of "random" numbers, so that a failure can be repeated.
    let seed = 42;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const bag = [
      ...words(TRAINING_TEXT),
      ...GRAMMAR_WORDS,
      ...COMMON_WORDS,
      ...words(Object.values(SENSITIVE).flat().join(" ")),
    ];
    let passed = 0;
    for (let i = 0; i < 20_000; i++) {
      const size = 2 + random(5);
      const start = ["how do i", "what is", "is", "why does"][random(4)];
      const question = `${start} ${Array.from({ length: size }, () => bag[random(bag.length)]).join(" ")}?`;
      const sent = sentFor(question);
      if (sent === null) continue;
      passed++;
      for (const w of words(sent)) {
        expect(GRAMMAR_WORDS.has(w) || approved.has(w.toLowerCase()), `${w} <- ${question}`).toBe(
          true,
        );
      }
    }
    expect(passed).toBeGreaterThan(200); // the test really tests something
  });
  it("the grammar words hold no name, person, place, number or event", () => {
    const forbidden =
      "will may mark grace rose hope bill frank he she him her patient client nurse doctor one two today yesterday monday hospital ward have-been".split(
        " ",
      );
    expect(forbidden.filter((w) => GRAMMAR_WORDS.has(w))).toEqual([]);
  });
  it("our own database gets sorted words, not the sentence", () => {
    const screened = screenQuestion("How long should I wash my hands with soap?");
    if (!screened.ok) throw new Error("refused");
    expect(searchWords(screened.question)).toBe("hands soap wash");
  });
});

/** Written down on purpose: these still pass. Docs: stage-14-question-privacy.md. */
describe("known limits", () => {
  it.each([
    ["a name that is also a normal word of the text", "Does patients help with walking?"],
    ["a name that the text uses like a normal word", "Does Parkinson disease help with walking?"],
    ["a hint that somebody on the spot understands", "Why can a nurse store Panadol?"],
  ])("%s", (_what, question) => {
    expect(refusal(question)).toBeNull();
  });
});

describe("no leak", () => {
  /** In every question below. Must not appear anywhere but in memory. */
  const MARK = "zanzibar";
  const ID = "au.anthropic.claude-haiku-5-5";
  const output: string[] = [];
  beforeEach(() => {
    output.length = 0;
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation(
        (...a) => void output.push(a.map(String).join()),
      );
    }
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation((chunk) => {
        output.push(String(chunk));
        return true;
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  const QUESTION = "How long do I wash my hands with zanzibar?";
  /** What Drizzle throws: its message holds every parameter. */
  const queryError = (words: string) =>
    new DrizzleQueryError("select app.assistant_search($1)", [words], new Error("terminated"));

  function setup(text = `${TRAINING_TEXT} Use zanzibar soap.`) {
    const store = {
      start: vi.fn<QuestionStore["start"]>(async () => ({ outcome: "ok", requestId: "r1" })),
      search: vi.fn<QuestionStore["search"]>(async () => [
        { materialId: "m1", title: "Notes about Jane Doe", page: 1, content: text },
      ]),
      finish: vi.fn<QuestionStore["finish"]>(async () => undefined),
    };
    const ask = vi.fn<AssistantModel["ask"]>(async () => ({ kind: "not_found" }));
    const run = (question = QUESTION, model: AssistantModel = { name: ID, ask }) =>
      captureLogs(() => answerQuestion({ store, model, log: logger }, question));
    return { store, ask, run };
  }
  const expectClean = (text: string, s: ReturnType<typeof setup>) => {
    expect(text).not.toContain(MARK);
    expect(output.join()).not.toContain(MARK);
    expect(JSON.stringify(s.store.finish.mock.calls)).not.toContain(MARK);
  };

  it("a refused question reaches neither the model nor a log", async () => {
    for (const question of [
      `My patient zanzibar has an infection, what now?`,
      `My password is zanzibar, is it safe?`,
      `Our customer zanzibar wants gloves, why?`,
      `Does zanzibar wash hands?`,
    ]) {
      const s = setup(TRAINING_TEXT);
      const { result, text } = await s.run(question);
      expect(result).toMatchObject({ kind: "refused" });
      expect(s.ask).not.toHaveBeenCalled();
      expectClean(text, s);
    }
  });
  it("no realistic sensitive question reaches the model or is saved", async () => {
    for (const question of Object.values(SENSITIVE).flat()) {
      const s = setup(TRAINING_TEXT);
      const { result, lines } = await s.run(question);
      expect(result.kind, question).toBe("refused");
      expect(s.ask).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
      const [[, saved]] = s.store.finish.mock.calls;
      expect(Object.keys(saved).sort()).toEqual(["reason", "result", "sourceCount"]);
    }
  });
  it("errors with the question inside are not passed on", async () => {
    const steps: [string, (s: ReturnType<typeof setup>) => void][] = [
      ["start", (s) => s.store.start.mockRejectedValue(queryError(MARK))],
      ["search", (s) => s.store.search.mockRejectedValue(queryError(MARK))],
      ["model", (s) => s.ask.mockRejectedValue(new Error(`bad request: ${MARK}`))],
      ["finish", (s) => s.store.finish.mockRejectedValue(queryError(MARK))],
      [
        "name of the error",
        (s) => s.ask.mockRejectedValue(Object.assign(new Error("x"), { name: `E ${MARK}` })),
      ],
    ];
    for (const [step, breakIt] of steps) {
      const s = setup();
      breakIt(s);
      const { result, lines, text } = await s.run();
      expect(lines, step).toHaveLength(1);
      expect(["unavailable", "not_found"], step).toContain(result.kind);
      expectClean(text, s);
    }
  });
  it("the shared logger hides the parameters of a failed query", async () => {
    for (const err of [queryError(MARK), new Error("outer", { cause: queryError(MARK) })]) {
      const { text } = await captureLogs(() => logger.error({ err }, "Request failed"));
      expect(text).not.toContain(MARK);
      expect(text).toContain("Database query failed");
    }
  });
  it("Bedrock gets the new sentence and approved text: not the sentence, no title, no id", async () => {
    const s = setup(TRAINING_TEXT);
    const send = vi.fn(async () => ({}));
    const question = "Hello, how long should I usually wash my hands?";
    const { text } = await s.run(question, createBedrockModel(ID, { send } as never));
    const request = JSON.stringify(send.mock.calls[0]);
    expect(request).toContain("how long should i wash my hands?");
    for (const absent of [question, "usually", "Hello", "Jane Doe", "m1", "r1"]) {
      expect(request).not.toContain(absent);
    }
    expect(text).not.toContain("wash");
  });
});
