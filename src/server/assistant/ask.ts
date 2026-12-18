import "server-only";
import { sql } from "drizzle-orm";
import { withDbContext } from "@/server/db/context";
import { ValidationError } from "@/server/errors";
import { logger } from "@/server/log/logger";
import { dbContext, type OrgActor } from "@/server/training/common";
import {
  answerQuestion,
  type AnswerLogger,
  type AssistantAnswer,
  type FoundPiece,
  type QuestionStore,
} from "./answer";
import { currentAssistantModel } from "./config";
import type { AssistantModel } from "./model";
import { MAX_CHARACTERS } from "./privacy";
import { kindForMimeType } from "@/lib/file-rules";

/**
 * The answer engine on the real database (Stage 14.5).
 *
 * Every step has its OWN short transaction with the RLS context of the person and the organization:
 *   start   READ COMMITTED (required by the database), holds the two daily-limit locks only until
 *           its commit. It is committed BEFORE the model is asked, so the question stays counted
 *           whatever happens later, and no lock is held while the model works.
 *   search  read only. The database function returns only ready, approved material that this
 *           person may open. The app checks every row a second time against `materials`
 *           (organization filter written out, plus the row rules of materials).
 *   finish  codes and numbers only.
 *
 * The question, the answer and the source text are never logged or saved. The caller must have
 * checked the organization (requireOrgPermission / apiRoute); the database checks the membership
 * and the switch again.
 */
export function databaseQuestionStore(actor: OrgActor): QuestionStore {
  const orgId = actor.org.id;
  const context = dbContext(actor);
  return {
    async start() {
      const { rows } = await withDbContext(
        context,
        (tx) =>
          tx.execute<{ outcome: string; request_id: string | null }>(
            sql`SELECT outcome, request_id FROM app.assistant_start_question(${orgId}::uuid)`,
          ),
        { isolationLevel: "read committed" },
      );
      const row = rows[0];
      if (row?.outcome === "ok" && row.request_id) {
        return { outcome: "ok", requestId: row.request_id };
      }
      if (row?.outcome === "user_limit" || row?.outcome === "organization_limit") {
        return { outcome: row.outcome };
      }
      // "disabled", and anything unexpected: the assistant is not there for this person.
      return { outcome: "disabled" };
    },

    async search(requestId, words) {
      const { rows } = await withDbContext(
        context,
        (tx) =>
          tx.execute<{
            material_id: string;
            title: string;
            mime_type: string;
            page: number | null;
            content: string;
          }>(
            sql`SELECT s.material_id, m.title, m.mime_type, s.page, s.content
                  FROM app.assistant_search(${orgId}::uuid, ${requestId}::uuid, ${words}) s
                  JOIN materials m ON m.id = s.material_id
                 WHERE m.organization_id = ${orgId}::uuid AND m.status = 'available'`,
          ),
        { isolationLevel: "read committed", accessMode: "read only" },
      );
      return rows.map((r): FoundPiece => ({
        materialId: r.material_id,
        title: r.title,
        page: r.page,
        // A PowerPoint file numbers its slides (extract.ts).
        unit: kindForMimeType(r.mime_type) === "pptx" ? "slide" : "page",
        content: r.content,
      }));
    },

    async finish(requestId, r) {
      const { rows } = await withDbContext(context, (tx) =>
        tx.execute<{ saved: boolean }>(
          sql`SELECT app.assistant_finish_question(${orgId}::uuid, ${requestId}::uuid,
                ${r.result}, ${r.reason ?? null}, ${r.sourceCount}::integer, ${r.model ?? null},
                ${r.inputTokens ?? null}::integer, ${r.outputTokens ?? null}::integer) AS saved`,
        ),
      );
      if (rows[0]?.saved !== true) throw new Error("Result not saved");
    },
  };
}

export interface AskOptions {
  /** Default: from ASSISTANT_MODEL (config.ts). `null`: no model, the assistant is unavailable. */
  model?: AssistantModel | null;
  log?: AnswerLogger;
  store?: QuestionStore;
  timeoutMs?: number;
}

/**
 * One question of one person in one organization. Input that is no question at all (not text,
 * empty, far too long) is refused BEFORE it is counted; everything else counts, also a question
 * that is refused or fails later (A5).
 */
export async function askAssistant(
  actor: OrgActor,
  question: unknown,
  options: AskOptions = {},
): Promise<AssistantAnswer> {
  if (typeof question !== "string" || question.trim() === "") {
    throw new ValidationError("Please type a question.");
  }
  if (question.length > 2 * MAX_CHARACTERS) {
    throw new ValidationError(`Please keep the question under ${MAX_CHARACTERS} characters.`);
  }
  const log = options.log ?? logger;
  let model: AssistantModel | null;
  try {
    model = options.model !== undefined ? options.model : currentAssistantModel();
  } catch (error) {
    log.warn({ errorName: safeName(error) }, "Assistant: model settings are wrong");
    model = null;
  }
  // No model: nothing is counted, because nothing could be answered.
  if (!model) return { kind: "unavailable" };
  return answerQuestion(
    {
      store: options.store ?? databaseQuestionStore(actor),
      model,
      log,
      timeoutMs: options.timeoutMs,
    },
    question,
  );
}

export interface AssistantStatus {
  /** On, and the person is a member. */
  enabled: boolean;
  questionsLeft: number;
  /** The next UTC midnight: both limits start again. */
  resetsAt: Date;
}

export async function getAssistantStatus(actor: OrgActor): Promise<AssistantStatus> {
  const { rows } = await withDbContext(
    dbContext(actor),
    (tx) =>
      tx.execute<{ enabled: boolean; questions_left: number }>(
        sql`SELECT enabled, questions_left FROM app.assistant_status(${actor.org.id}::uuid)`,
      ),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  const now = new Date();
  const resetsAt = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
  const row = rows[0];
  return {
    enabled: row?.enabled === true,
    questionsLeft: row?.enabled === true ? Number(row.questions_left) : 0,
    resetsAt,
  };
}

const safeName = (error: unknown) =>
  error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : "Error";
