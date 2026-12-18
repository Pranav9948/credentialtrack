import { z } from "zod";
import { apiRoute } from "@/server/api/handler";
import { askAssistant, getAssistantStatus } from "@/server/assistant/ask";
import { publicAnswer, type AskResponse } from "@/server/assistant/public-answer";
import { AppError, UnavailableError, toAppError } from "@/server/errors";
import { isTemporarilyUnavailable } from "@/server/training/certificate-register";

/**
 * POST /api/v1/orgs/{slug}/assistant/questions   (org:view: every active member)     Stage 14.6
 * Body: { "question": "..." }
 *
 * One question to the AI assistant. apiRoute checks the session, the same origin and the ACTIVE
 * membership first; the database then checks the membership, the on/off switch, the daily limits
 * and which approved material this person may open. Response:
 * `{ data: { answer, status } }` - no material ids, no source text (public-answer.ts).
 *
 * A route, not a Server Action: Next.js can print Server Action arguments in development, and
 * the question must never reach a log. apiRoute never logs request bodies.
 */
const params = z.object({ slug: z.string().min(1).max(100) });
// The service checks the content; this only keeps the body small and typed.
const body = z.object({ question: z.string().max(2000) });

export const POST = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/assistant/questions",
    params,
    body,
    org: { slug: ({ params }) => params.slug, permission: "org:view", required: true },
    // A database that cannot be reached (also during the membership check): 503, so the page
    // shows "not available, try again" instead of a general error.
    mapError: (error) =>
      !(error instanceof AppError) && isTemporarilyUnavailable(error)
        ? new UnavailableError("The assistant is not available at the moment.", { cause: error })
        : toAppError(error),
  },
  async ({ user, org, body, log }): Promise<AskResponse> => {
    const actor = { user, org };
    const answer = publicAnswer(await askAssistant(actor, body.question, { log }));
    let status: AskResponse["status"] = null;
    try {
      const s = await getAssistantStatus(actor);
      status = { ...s, resetsAt: s.resetsAt.toISOString() };
    } catch (error) {
      log.warn({ err: error }, "Assistant: status not read after a question");
    }
    return { answer, status };
  },
);
