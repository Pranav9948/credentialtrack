import "server-only";
import {
  PROVIDER_MESSAGE_ID,
  isValidRecipient,
  type EmailMessage,
  type EmailOutcome,
  type EmailSendContext,
  type EmailSender,
} from "./email";

/**
 * Amazon SES (API v2, SendEmail) e-mail adapter - Stage 15.6. BUILT, NOT ENABLED.
 *
 * It does not import an AWS SDK: the SES call is a `SesTransport` function given to it. Wiring it
 * to `@aws-sdk/client-sesv2` (a new package) needs approval, and real sending also needs SES
 * production access and a verified domain (design E2). Until then automation-api.ts refuses to
 * start with AUTOMATION_EMAIL_PROVIDER=ses, in every environment.
 *
 * Outcomes follow the rules of app.automation_record_email_result (0060):
 *   sent       only with a MessageId from SES (proof of acceptance)
 *   retryable  only when SES's answer proves it did NOT accept the message (throttling, limits)
 *   permanent  SES refused it (rejected message, unverified sender, bad request, ...)
 *   unknown    everything unclear: timeout, lost connection, 5xx, an answer without MessageId
 */

/** The SESv2 SendEmail input this adapter builds (field names as in the AWS API). */
export interface SesSendEmailInput {
  FromEmailAddress: string;
  Destination: { ToAddresses: [string] };
  Content: {
    Simple: {
      Subject: { Data: string; Charset: "UTF-8" };
      Body: { Text: { Data: string; Charset: "UTF-8" }; Html: { Data: string; Charset: "UTF-8" } };
    };
  };
  ConfigurationSetName?: string;
  EmailTags: { Name: string; Value: string }[];
}

/** Performs SendEmail (e.g. SESv2Client.send(new SendEmailCommand(input), { abortSignal })). */
export type SesTransport = (
  input: SesSendEmailInput,
  options: { abortSignal: AbortSignal },
) => Promise<{ MessageId?: string | undefined }>;

export interface SesEmailSettings {
  region: string;
  from: string;
  configurationSet: string | null;
}

export const SES_SEND_TIMEOUT_MS = 5_000;

const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const CONFIGURATION_SET = /^[A-Za-z0-9_-]{1,64}$/;
const TAG_VALUE = /^[A-Za-z0-9_-]{1,256}$/;

export class SesSettingsError extends Error {
  constructor(readonly setting: string) {
    super(`${setting} is missing or not valid`);
    this.name = "SesSettingsError";
  }
}

/** Validates the SES settings (names only in errors, never values). */
export function sesEmailSettings(env: Record<string, string | undefined>): SesEmailSettings {
  const region = env.AUTOMATION_SES_REGION?.trim() ?? "";
  if (!REGION.test(region)) throw new SesSettingsError("AUTOMATION_SES_REGION");
  const from = env.AUTOMATION_EMAIL_FROM?.trim() ?? "";
  if (!isValidRecipient(from)) throw new SesSettingsError("AUTOMATION_EMAIL_FROM");
  const set = env.AUTOMATION_SES_CONFIGURATION_SET?.trim() ?? "";
  if (set && !CONFIGURATION_SET.test(set)) {
    throw new SesSettingsError("AUTOMATION_SES_CONFIGURATION_SET");
  }
  return { region, from, configurationSet: set || null };
}

/** SES error names (SESv2) whose answer proves the message was NOT accepted, but may be later. */
const RETRYABLE: Record<string, string> = {
  TooManyRequestsException: "provider_throttled",
  ThrottlingException: "provider_throttled",
  LimitExceededException: "provider_limit",
  SendingPausedException: "provider_paused",
};
/** SES refused the message for good: nothing was sent. */
const PERMANENT: Record<string, string> = {
  MessageRejected: "provider_rejected",
  MailFromDomainNotVerifiedException: "provider_sender_not_verified",
  AccountSuspendedException: "provider_account_suspended",
  BadRequestException: "provider_bad_request",
  NotFoundException: "provider_config",
  ValidationException: "provider_bad_request",
};

/** Maps an error of the SES call to an outcome. When in doubt: unknown (never resent). */
export function classifySesError(error: unknown): EmailOutcome {
  const e = (error ?? {}) as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const name = typeof e.name === "string" ? e.name : "";
  if (name === "AbortError" || name === "TimeoutError") {
    return { outcome: "unknown", errorCode: "provider_timeout" };
  }
  if (Object.hasOwn(RETRYABLE, name)) return { outcome: "retryable", errorCode: RETRYABLE[name] };
  if (Object.hasOwn(PERMANENT, name)) return { outcome: "permanent", errorCode: PERMANENT[name] };
  const status = e.$metadata?.httpStatusCode;
  // A 4xx we do not know: SES answered and refused the request, so nothing was accepted.
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 408) {
    return status === 429
      ? { outcome: "retryable", errorCode: "provider_throttled" }
      : { outcome: "permanent", errorCode: "provider_refused" };
  }
  // 5xx, 408, network errors, anything else: it may have been accepted.
  return { outcome: "unknown", errorCode: "provider_error" };
}

export function createSesEmailSender(options: {
  transport: SesTransport;
  settings: SesEmailSettings;
  timeoutMs?: number;
}): EmailSender {
  const timeoutMs = options.timeoutMs ?? SES_SEND_TIMEOUT_MS;
  return {
    kind: "ses",
    async send(message: EmailMessage, context: EmailSendContext): Promise<EmailOutcome> {
      if (!isValidRecipient(message.to)) {
        return { outcome: "permanent", errorCode: "invalid_recipient" }; // never handed over
      }
      const tags = [
        { Name: "delivery_id", Value: context.deliveryId },
        { Name: "attempt", Value: String(context.attempt) },
      ].filter((t) => TAG_VALUE.test(t.Value));
      const input: SesSendEmailInput = {
        FromEmailAddress: options.settings.from,
        Destination: { ToAddresses: [message.to] },
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: "UTF-8" },
            Body: {
              Text: { Data: message.text, Charset: "UTF-8" },
              Html: { Data: message.html, Charset: "UTF-8" },
            },
          },
        },
        ...(options.settings.configurationSet
          ? { ConfigurationSetName: options.settings.configurationSet }
          : {}),
        EmailTags: tags,
      };
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeoutMs);
      try {
        const answer = await options.transport(input, { abortSignal: abort.signal });
        const id = answer?.MessageId;
        return typeof id === "string" && PROVIDER_MESSAGE_ID.test(id)
          ? { outcome: "sent", providerMessageId: id }
          : { outcome: "unknown", errorCode: "invalid_provider_answer" };
      } catch (error) {
        return abort.signal.aborted
          ? { outcome: "unknown", errorCode: "provider_timeout" }
          : classifySesError(error);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
