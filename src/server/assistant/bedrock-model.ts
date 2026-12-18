import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { INSTRUCTIONS, MAX_SOURCES, parseReply, userMessage, type AssistantModel } from "./model";

/**
 * Amazon Bedrock (Stage 14.7). Not used until a deployment is approved (Stage 14.9).
 *
 * WHERE THE TEXT GOES: the client always calls Sydney, and only "au." profiles are accepted. AWS
 * documents that such a profile processes requests in Sydney and Melbourne only. "global." and
 * other profiles, which may leave Australia, are refused when the app starts to use the model.
 *
 * WHAT GOES IN: only the question rebuilt by the privacy check and pieces of approved text, named
 * "S1", "S2", ... (answer.ts). No title, id, name or original question ever reaches this file.
 *
 * COST: at most 8 pieces go in, the answer has a fixed limit, and one question makes at most two
 * requests: one repeat after a short problem of the service, never after any other error. The
 * SDK's own repeats are switched off, so they cannot add to that.
 *
 * ERRORS: a failed call throws a BedrockCallError with a fixed code. The message of the service is
 * never kept: it could repeat the text that was sent.
 *
 * The JSON form is asked for in the instructions and checked strictly (parseReply). Bedrock's own
 * "structured outputs" are not used: AWS says the first request of a day can take 90 seconds.
 */
export const BEDROCK_REGION = "ap-southeast-2";
const MODEL_ID = /^au\.anthropic\.claude-[a-z0-9-]{1,60}(?::\d{1,2})?$/;

export const MAX_OUTPUT_TOKENS = 4_000;
/** One question: the first request and at most one repeat. */
export const MAX_REQUESTS = 2;
/** Wait before the repeat. Short: the person is waiting, and the time limit of 25 s still counts. */
export const RETRY_DELAY_MS = 800;

export class AssistantConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssistantConfigError";
  }
}

/** The only things a failed call may say about itself. Safe to log: no text of the service. */
export const BEDROCK_ERROR_CODES = [
  "throttled",
  "service_unavailable",
  "model_not_ready",
  "network",
  "timeout",
  "access_denied",
  "credentials_missing",
  "model_not_found",
  "bad_request",
  "unknown",
] as const;
export type BedrockErrorCode = (typeof BEDROCK_ERROR_CODES)[number];

/** Short problems of the service: one repeat may help. */
const RETRYABLE: ReadonlySet<BedrockErrorCode> = new Set([
  "throttled",
  "service_unavailable",
  "model_not_ready",
  "network",
]);

export class BedrockCallError extends Error {
  constructor(
    readonly code: BedrockErrorCode,
    readonly attempts: number,
  ) {
    super(`Amazon Bedrock call failed: ${code}`);
    this.name = "BedrockCallError";
  }
}

const NAMES: Record<string, BedrockErrorCode> = {
  ThrottlingException: "throttled",
  ServiceQuotaExceededException: "throttled",
  TooManyRequestsException: "throttled",
  ServiceUnavailableException: "service_unavailable",
  InternalServerException: "service_unavailable",
  ModelNotReadyException: "model_not_ready",
  ModelTimeoutException: "timeout",
  TimeoutError: "network",
  AccessDeniedException: "access_denied",
  UnrecognizedClientException: "access_denied",
  ExpiredTokenException: "credentials_missing",
  CredentialsProviderError: "credentials_missing",
  ResourceNotFoundException: "model_not_found",
  ValidationException: "bad_request",
  ModelErrorException: "bad_request",
};
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/** Reads only the name, the network code and the HTTP status of an error. Never its message. */
export function bedrockErrorCode(error: unknown): BedrockErrorCode {
  if (typeof error !== "object" || error === null) return "unknown";
  const e = error as { name?: unknown; code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (typeof e.name === "string" && Object.hasOwn(NAMES, e.name)) return NAMES[e.name];
  if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return "network";
  const status = e.$metadata?.httpStatusCode;
  if (status === 429) return "throttled";
  if (typeof status === "number" && status >= 500) return "service_unavailable";
  return "unknown";
}

type Env = Record<string, string | undefined>;
/** The explicit switch, besides ASSISTANT_MODEL=bedrock. Its value is fixed so that it is meant. */
export const BEDROCK_SWITCH = "ASSISTANT_BEDROCK_ALLOWED";
export const BEDROCK_SWITCH_VALUE = "send-approved-text-to-bedrock";

/**
 * Real Bedrock only on AWS, in a production build, with the explicit switch. A developer's machine,
 * the development server, a local production build and the tests all fail this check, so a wrong
 * or copied setting cannot send anything to AWS. Returns the reason, or null when allowed.
 */
export function bedrockBlockedReason(env: Env = process.env): string | null {
  if (env.VITEST || env.NODE_ENV === "test") return "Amazon Bedrock is never used in tests";
  if (env[BEDROCK_SWITCH] !== BEDROCK_SWITCH_VALUE) {
    return `Amazon Bedrock needs ${BEDROCK_SWITCH}=${BEDROCK_SWITCH_VALUE}`;
  }
  if (env.NODE_ENV !== "production") return "Amazon Bedrock is used only in a production build";
  // Set by AWS itself in ECS Fargate and in Lambda, not on a developer's machine.
  const onAws = Boolean(env.AWS_EXECUTION_ENV?.trim() || env.ECS_CONTAINER_METADATA_URI_V4?.trim());
  if (!onAws) return "Amazon Bedrock is used only on AWS (ECS or Lambda)";
  return null;
}

type Send = Pick<BedrockRuntimeClient, "send">;

function defaultClient(): Send {
  const blocked = bedrockBlockedReason();
  if (blocked) throw new AssistantConfigError(blocked);
  // maxAttempts 1: the repeat is ours (below), so a question never makes more than two requests.
  return new BedrockRuntimeClient({ region: BEDROCK_REGION, maxAttempts: 1 });
}

/** Waits, unless the question's time is up. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });

export function createBedrockModel(
  modelId: string,
  client?: Send,
  options: { retryDelayMs?: number } = {},
): AssistantModel {
  if (!MODEL_ID.test(modelId)) {
    throw new AssistantConfigError(
      'ASSISTANT_MODEL_ID must be an Australian Claude profile ("au.anthropic.claude-...")',
    );
  }
  const bedrock = client ?? defaultClient();
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;

  async function send(command: ConverseCommand, signal: AbortSignal) {
    for (let attempt = 1; ; attempt++) {
      // The time of the question is up: nothing more is sent.
      if (signal.aborted) throw new BedrockCallError("timeout", attempt - 1);
      try {
        return await bedrock.send(command, { abortSignal: signal });
      } catch (error) {
        const code = signal.aborted ? "timeout" : bedrockErrorCode(error);
        if (attempt >= MAX_REQUESTS || !RETRYABLE.has(code)) {
          throw new BedrockCallError(code, attempt);
        }
      }
      try {
        await pause(retryDelayMs, signal);
      } catch {
        throw new BedrockCallError("timeout", attempt);
      }
    }
  }

  return {
    name: modelId,
    async ask({ question, sources }, abortSignal) {
      // The engine never gives more; checked here too, because this is where the cost is.
      if (sources.length === 0 || sources.length > MAX_SOURCES) {
        throw new BedrockCallError("bad_request", 0);
      }
      const reply = await send(
        new ConverseCommand({
          modelId,
          system: [{ text: INSTRUCTIONS }],
          messages: [{ role: "user", content: [{ text: userMessage(question, sources) }] }],
          inferenceConfig: { maxTokens: MAX_OUTPUT_TOKENS },
          // Finding a passage needs little thinking; "low" is faster and cheaper.
          additionalModelRequestFields: { output_config: { effort: "low" } },
        }),
        abortSignal,
      );
      const usage = {
        inputTokens: reply.usage?.inputTokens,
        outputTokens: reply.usage?.outputTokens,
      };
      const stop: string | undefined = reply.stopReason;
      if (stop === "refusal" || stop === "content_filtered" || stop === "guardrail_intervened") {
        return { kind: "refused", ...usage };
      }
      // For example cut off at the limit: half an answer is no answer.
      if (stop !== "end_turn") return { kind: "invalid", ...usage };
      const content = reply.output?.message?.content;
      if (!Array.isArray(content)) return { kind: "invalid", ...usage };
      const text = content.map((block) => block.text ?? "").join("");
      return { ...parseReply(text), ...usage };
    },
  };
}
