import { AssistantConfigError, bedrockBlockedReason, createBedrockModel } from "./bedrock-model";
import type { AssistantModel } from "./model";
import { testModel } from "./test-model";

/**
 * Which model answers (Stage 14):
 *   ASSISTANT_MODEL             empty: none, the assistant is not available | "test" | "bedrock"
 *   ASSISTANT_MODEL_ID          for "bedrock": the profile, "au.anthropic.claude-..."
 *   ASSISTANT_BEDROCK_ALLOWED   for "bedrock": must be "send-approved-text-to-bedrock"
 *
 * "bedrock" also needs a production build running on AWS, and is refused in tests
 * (bedrockBlockedReason). There is no key: on AWS the role of the app gives the access.
 * "test" is refused in production. Any wrong setting is an AssistantConfigError, and the assistant
 * is then "not available"; nothing is counted.
 */
type Env = Record<string, string | undefined>;

export function assistantModelFromEnv(env: Env = process.env): AssistantModel | null {
  const choice = env.ASSISTANT_MODEL?.trim() ?? "";
  if (choice === "") return null;
  if (choice === "bedrock") {
    const blocked = bedrockBlockedReason(env);
    if (blocked) throw new AssistantConfigError(blocked);
    return createBedrockModel(env.ASSISTANT_MODEL_ID?.trim() ?? "");
  }
  if (choice === "test") {
    if (env.NODE_ENV === "production") {
      throw new AssistantConfigError("The test model must not answer in production");
    }
    return testModel;
  }
  throw new AssistantConfigError('ASSISTANT_MODEL must be empty, "test" or "bedrock"');
}

let cached: { key: string; model: AssistantModel | null } | undefined;

/**
 * The model for this server, made once (one Bedrock client per container), and made again only if
 * the settings change. A wrong setting is not kept: it is reported again on the next question.
 */
export function currentAssistantModel(env: Env = process.env): AssistantModel | null {
  const key = JSON.stringify([
    env.ASSISTANT_MODEL,
    env.ASSISTANT_MODEL_ID,
    env.ASSISTANT_BEDROCK_ALLOWED,
    env.NODE_ENV,
  ]);
  if (cached?.key === key) return cached.model;
  const model = assistantModelFromEnv(env);
  cached = { key, model };
  return model;
}
