import { BEDROCK_ERROR_CODES, BedrockCallError } from "./bedrock-model";
import type { AssistantModel, ModelReply, SourcePiece } from "./model";
import { releaseQuestion, screenQuestion, searchWords, type PrivacyReason } from "./privacy";
import { statementsSupported } from "./quotes";
import { checkAnswer, checkQuestion, type RefusalReason } from "./rules";

/**
 * One question from start to end (Stage 14.5):
 *
 *   1. count it (switch, daily limits)          the database decides, under a lock
 *   2. fixed rules on the question              privacy step 1, medical advice, certificates
 *   3. search                                   with sorted words, never the sentence. The database
 *                                               returns only what this person may open
 *   4. nothing found -> say so                  the model is not asked
 *      every word checked (privacy step 2), and   the model gets a NEW sentence: fixed grammar
 *      the question built again                 words and words copied from the approved text
 *   5. the model answers with quotes
 *   6. every quote and number is checked        one mistake rejects the whole answer
 *   7. fixed rules on the answer
 *   8. save the result                          codes and numbers only
 *
 * The question and the answer are never saved or logged. The sources in the result come from the
 * database rows, never from the model.
 */
export interface FoundPiece {
  materialId: string;
  title: string;
  page: number | null;
  /** Stage 14.6: what the number counts. PowerPoint files have slides. Default "page". */
  unit?: PageUnit;
  content: string;
}

export type PageUnit = "page" | "slide";

export type LogResult = "answered" | "not_found" | "refused" | "failed";

export interface QuestionResult {
  result: LogResult;
  reason?: string;
  sourceCount: number;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** The database functions of drizzle/0059, for ONE person in ONE organization. */
export interface QuestionStore {
  start(): Promise<
    | { outcome: "ok"; requestId: string }
    | { outcome: "disabled" | "user_limit" | "organization_limit" }
  >;
  /** `words`: from searchWords(), never the question itself. */
  search(requestId: string, words: string): Promise<FoundPiece[]>;
  finish(requestId: string, result: QuestionResult): Promise<void>;
}

export interface AnswerSource {
  materialId: string;
  title: string;
  page: number | null;
  unit?: PageUnit;
}

export type AssistantAnswer =
  | {
      kind: "answer";
      /** What the model was really asked, and everyday words it did not get. To show, not to log. */
      asked: string;
      leftOut: string[];
      /** `source` is the index in `sources`. */
      statements: { text: string; quote: string; source: number }[];
      sources: AnswerSource[];
    }
  | ({ kind: "not_found" } & Partial<Sent>)
  | ({
      kind: "refused";
      reason: "medical_advice" | "patient_data" | "credential_claim" | PrivacyReason | "other";
      /** Words nobody could check, to show to the person who asked. Never log them. */
      words?: string[];
    } & Partial<Sent>)
  | { kind: "limit"; scope: "user" | "organization" }
  | { kind: "disabled" }
  | ({ kind: "unavailable" } & Partial<Sent>);

/**
 * Stage 14.6: the question the model was really given, so the person can see what an answer (or
 * no answer) is based on. Present on every result after the model was asked. To show, never log.
 */
export interface Sent {
  asked: string;
  leftOut: string[];
}

export interface AnswerLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

export const MODEL_TIMEOUT_MS = 25_000;

export async function answerQuestion(
  deps: { store: QuestionStore; model: AssistantModel; log: AnswerLogger; timeoutMs?: number },
  question: string,
): Promise<AssistantAnswer> {
  const { store, model, log } = deps;
  let started: Awaited<ReturnType<QuestionStore["start"]>>;
  try {
    started = await store.start();
  } catch (error) {
    // For example: too many questions of this organization at the same moment.
    log.warn({ errorName: errorName(error) }, "Assistant: question not started");
    return { kind: "unavailable" };
  }
  if (started.outcome === "disabled") return { kind: "disabled" };
  if (started.outcome !== "ok") {
    return { kind: "limit", scope: started.outcome === "user_limit" ? "user" : "organization" };
  }
  const { requestId } = started;

  /** A log entry that fails must not cost the person their answer; the question is counted. */
  const finish = async (result: QuestionResult, answer: AssistantAnswer) => {
    try {
      await store.finish(requestId, result);
    } catch (error) {
      log.warn({ requestId, errorName: errorName(error) }, "Assistant: result not saved");
    }
    return answer;
  };
  const refuse = (reason: RefusalReason, used: Partial<QuestionResult> = {}, sent?: Sent) =>
    finish(
      { ...used, result: "refused", reason, sourceCount: 0 },
      // An answer without support is the same to the reader as no answer in the material.
      reason === "unsupported_answer"
        ? { kind: "not_found", ...sent }
        : { kind: "refused", reason: reason === "model_refused" ? "other" : reason, ...sent },
    );

  const screened = screenQuestion(question);
  if (!screened.ok) return refuse(screened.reason);
  const forbidden = checkQuestion(screened.question);
  if (forbidden) return refuse(forbidden);

  const words = searchWords(screened.question);
  if (words === "") return refuse("not_checkable");

  let pieces: FoundPiece[];
  try {
    pieces = await store.search(requestId, words);
  } catch (error) {
    log.warn({ requestId, errorName: errorName(error) }, "Assistant: search failed");
    return finish(
      { result: "failed", reason: "search_failed", sourceCount: 0 },
      { kind: "unavailable" },
    );
  }
  if (pieces.length === 0) {
    return finish({ result: "not_found", sourceCount: 0 }, { kind: "not_found" });
  }

  const released = releaseQuestion(
    screened.question,
    pieces.map((p) => p.content),
  );
  if (!released.ok) {
    const { reason, words } = released;
    return finish(
      { result: "refused", reason, sourceCount: 0 },
      { kind: "refused", reason, words },
    );
  }

  const sent: Sent = { asked: released.question as string, leftOut: released.leftOut };
  const sources: SourcePiece[] = pieces.map((p, i) => ({
    ref: `S${i + 1}`,
    text: p.content,
  }));
  let reply: ModelReply;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? MODEL_TIMEOUT_MS);
  try {
    reply = await model.ask({ question: released.question, sources }, signal);
  } catch (error) {
    const reason = signal.aborted ? "model_timeout" : "model_unavailable";
    // The name only: a message from the service could repeat the text.
    log.warn(
      { requestId, reason, errorName: errorName(error), ...modelErrorFacts(error) },
      "Assistant: no answer",
    );
    return finish(
      { result: "failed", reason, sourceCount: 0, model: model.name },
      { kind: "unavailable", ...sent },
    );
  }

  const used = {
    model: model.name,
    inputTokens: reply.inputTokens,
    outputTokens: reply.outputTokens,
  };
  if (reply.kind === "not_found") {
    return finish({ ...used, result: "not_found", sourceCount: 0 }, { kind: "not_found", ...sent });
  }
  if (reply.kind === "refused") return refuse("model_refused", used, sent);
  if (reply.kind === "invalid") {
    return finish(
      { ...used, result: "failed", reason: "invalid_reply", sourceCount: 0 },
      { kind: "unavailable", ...sent },
    );
  }

  const texts = new Map(sources.map((s) => [s.ref, s.text]));
  if (!statementsSupported(reply.statements, texts))
    return refuse("unsupported_answer", used, sent);
  const bad = checkAnswer(reply.statements.map((s) => s.text).join("\n"));
  if (bad) return refuse(bad, used, sent);

  const answer = { ...withSources(reply.statements, pieces), ...sent };
  return finish({ ...used, result: "answered", sourceCount: answer.sources.length }, answer);
}

/** Two pieces of the same page are one source for the reader. */
function withSources(
  statements: readonly { text: string; source: string; quote: string }[],
  pieces: readonly FoundPiece[],
) {
  const sources: AnswerSource[] = [];
  const shown = statements.map(({ text, quote, source }) => {
    const { materialId, title, page, unit } = pieces[Number(source.slice(1)) - 1];
    let index = sources.findIndex((s) => s.materialId === materialId && s.page === page);
    if (index < 0) index = sources.push({ materialId, title, page, ...(unit ? { unit } : {}) }) - 1;
    return { text, quote, source: index };
  });
  return { kind: "answer" as const, statements: shown, sources };
}

/** The kind of error. Only if it looks like one: a name can be changed to any text. */
/** A fixed code and the number of requests (bedrock-model.ts), never a message. */
function modelErrorFacts(error: unknown): { errorCode?: string; attempts?: number } {
  if (!(error instanceof BedrockCallError)) return {};
  const code = (BEDROCK_ERROR_CODES as readonly string[]).includes(error.code)
    ? error.code
    : "unknown";
  return { errorCode: code, attempts: Number.isSafeInteger(error.attempts) ? error.attempts : 0 };
}

const errorName = (error: unknown) =>
  error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : "Error";
