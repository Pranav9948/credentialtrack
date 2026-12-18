import type { AssistantAnswer } from "./answer";

/**
 * Stage 14.6: what the browser gets for one question. Built only from the engine's result, and
 * deliberately smaller: no material ids, no storage keys, no quotes and no other source text.
 * The sources are the title and page of approved material the person may open. `asked` is the
 * rebuilt question the model really got: shown once, never saved or logged.
 */
export interface PublicSource {
  title: string;
  /** null: the file has no fixed pages (Word). */
  page: number | null;
  unit: "page" | "slide";
}

export interface PublicSent {
  asked: string;
  leftOut: string[];
}

export type PublicRefusal =
  | "medical_advice"
  | "patient_data"
  | "credential_claim"
  | "personal_data"
  | "confidential"
  | "secret"
  | "not_checkable"
  | "other";

export type PublicAnswer =
  | ({
      kind: "answer";
      /** `source` is the index in `sources`. */
      statements: { text: string; source: number }[];
      sources: PublicSource[];
    } & PublicSent)
  | ({ kind: "not_found" } & Partial<PublicSent>)
  | ({ kind: "refused"; reason: PublicRefusal; words?: string[] } & Partial<PublicSent>)
  | { kind: "limit"; scope: "user" | "organization" }
  | { kind: "disabled" }
  | ({ kind: "unavailable" } & Partial<PublicSent>);

export interface PublicStatus {
  enabled: boolean;
  questionsLeft: number;
  /** ISO time of the next UTC midnight, when both daily limits start again. */
  resetsAt: string;
}

export interface AskResponse {
  answer: PublicAnswer;
  /** null when the status could not be read after the question. */
  status: PublicStatus | null;
}

const sentOf = (a: { asked?: string; leftOut?: string[] }): Partial<PublicSent> =>
  a.asked === undefined ? {} : { asked: a.asked, leftOut: [...(a.leftOut ?? [])] };

export function publicAnswer(a: AssistantAnswer): PublicAnswer {
  switch (a.kind) {
    case "answer":
      return {
        kind: "answer",
        statements: a.statements.map(({ text, source }) => ({ text, source })),
        sources: a.sources.map(({ title, page, unit }) => ({ title, page, unit: unit ?? "page" })),
        asked: a.asked,
        leftOut: [...a.leftOut],
      };
    case "not_found":
      return { kind: "not_found", ...sentOf(a) };
    case "refused":
      return {
        kind: "refused",
        reason: a.reason,
        ...(a.words && a.words.length > 0 ? { words: [...a.words] } : {}),
        ...sentOf(a),
      };
    case "limit":
      return { kind: "limit", scope: a.scope };
    case "disabled":
      return { kind: "disabled" };
    case "unavailable":
      return { kind: "unavailable", ...sentOf(a) };
  }
}
