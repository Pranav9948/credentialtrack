import { type AssistantModel, type SourcePiece } from "./model";

/**
 * The test model (Stage 14.5): no network, no cost, always the same answer. It repeats the sentences
 * that share most words with the question. It understands nothing, so it can check the app but
 * never the quality of answers. Refused in production (config.ts).
 */
export const TEST_MODEL_NAME = "test-model";

const words = (text: string) =>
  new Set(
    (text.toLowerCase().match(/\p{L}{4,}/gu) ?? []).map((w) => w.replace(/(?:ing|es|s)$/, "")),
  );

export const testModel: AssistantModel = {
  name: TEST_MODEL_NAME,
  async ask({ question, sources }) {
    const wanted = words(question);
    const sentences = sources.flatMap(({ ref, text }: SourcePiece) =>
      text
        .split(/(?<=[.!?])\s+|\n/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 12 && s.length <= 600)
        .map((s) => ({
          text: s,
          source: ref,
          quote: s,
          score: [...words(s)].filter((w) => wanted.has(w)).length,
        })),
    );
    const best = sentences
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2)
      .map(({ text, source, quote }) => ({ text, source, quote }));
    return best.length > 0 ? { kind: "answer", statements: best } : { kind: "not_found" };
  },
};
