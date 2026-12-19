import "server-only";
import { randomUUID } from "node:crypto";

/**
 * Reminder e-mails (Stage 15 decision E2; Stage 15.6): backend-owned, OFF unless the gate
 * AUTOMATION_EMAIL_ALLOWED is "true". The address is read from PostgreSQL at send time inside the
 * Automation API Lambda; it is never returned to n8n, stored in email_deliveries or logged.
 *
 * Content (E2): a generic notice and a link only - no names, titles, dates, organization names or
 * report content. Each allowed kind (the database allowlist) has its own wording and link; all of
 * them belong to the template family `notification_v1` (email_deliveries.template).
 *
 * Senders: FakeEmailSender (local development and tests; never sends anything) and the Amazon
 * SES adapter in email-ses.ts (built, not enabled: it needs an approved SDK package and SES
 * production access; automation-api.ts refuses to start with it).
 */

// ------------------------------------------------------------------------------ outcomes

export type EmailOutcome =
  | { outcome: "sent"; providerMessageId: string }
  /** The provider's answer PROVES it was not accepted (throttled, refused before acceptance). */
  | { outcome: "retryable"; errorCode: string }
  /** The provider refused it for good, or we never sent it: nothing was sent. */
  | { outcome: "permanent"; errorCode: string }
  /** We cannot tell (timeout after sending, connection lost): never resent. */
  | { outcome: "unknown"; errorCode: string };

/** Same rules as the CHECKs on email_deliveries (0060). */
export const PROVIDER_MESSAGE_ID = /^[A-Za-z0-9._@<>+=-]{1,200}$/;
export const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * An adapter's answer as it may be recorded. "sent" needs a well-formed provider message id
 * (otherwise we cannot prove acceptance: unknown); error codes are reduced to safe codes.
 */
export function checkedOutcome(value: unknown): EmailOutcome {
  const o = (value ?? {}) as {
    outcome?: unknown;
    providerMessageId?: unknown;
    errorCode?: unknown;
  };
  const code = typeof o.errorCode === "string" && ERROR_CODE.test(o.errorCode) ? o.errorCode : null;
  switch (o.outcome) {
    case "sent":
      return typeof o.providerMessageId === "string" &&
        PROVIDER_MESSAGE_ID.test(o.providerMessageId)
        ? { outcome: "sent", providerMessageId: o.providerMessageId }
        : { outcome: "unknown", errorCode: "invalid_provider_answer" };
    case "retryable":
    case "permanent":
    case "unknown":
      return { outcome: o.outcome, errorCode: code ?? "provider_error" };
    default:
      return { outcome: "unknown", errorCode: "invalid_provider_answer" };
  }
}

// ------------------------------------------------------------------------------ senders

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Identifies one send attempt (for provider tags and the fake outbox); never personal data. */
export interface EmailSendContext {
  /** email_deliveries.id */
  deliveryId: string;
  /** 1 = first attempt (the claim counts it) */
  attempt: number;
}

export interface EmailSender {
  readonly kind: "fake" | "ses";
  /**
   * Sends one message. Resolves with what the provider PROVED; throws or hangs only when the
   * outcome is unclear (the caller then records "unknown" - never resent).
   */
  send(message: EmailMessage, context: EmailSendContext): Promise<EmailOutcome>;
}

/** One simulated delivery of the fake sender. */
export interface FakeDelivery {
  context: EmailSendContext;
  message: EmailMessage;
}

/**
 * Keeps the messages in memory (tests read `sent` / `deliveries`). Never sends anything, never
 * writes anything to disk or to the log.
 */
export class FakeEmailSender implements EmailSender {
  readonly kind = "fake";
  readonly sent: EmailMessage[] = [];
  readonly deliveries: FakeDelivery[] = [];
  /** Tests: the next outcomes to return instead of "sent" (nothing is recorded for them). */
  readonly script: EmailOutcome[] = [];

  async send(message: EmailMessage, context: EmailSendContext): Promise<EmailOutcome> {
    const scripted = this.script.shift();
    if (scripted) return scripted;
    this.sent.push(message);
    this.deliveries.push({ context: { ...context }, message });
    return { outcome: "sent", providerMessageId: `fake-${randomUUID()}` };
  }

  /** How many times this delivery was handed to the "provider" successfully. */
  sentCount(deliveryId: string): number {
    return this.deliveries.filter((d) => d.context.deliveryId === deliveryId).length;
  }
}

// ------------------------------------------------------------------------------ recipients

/**
 * A single, plain address that a provider can take as one recipient: no display name, no list,
 * no spaces or control characters (no header injection), at most 254 characters, a dotted domain.
 * Deliberately stricter than RFC 5322; anything else is not sent (permanent, invalid_recipient).
 */
const ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?=.{4,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

export function isValidRecipient(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 254) return false;
  if (!ADDRESS.test(value)) return false;
  const local = value.slice(0, value.lastIndexOf("@"));
  return !local.startsWith(".") && !local.endsWith(".") && !local.includes("..");
}

// ------------------------------------------------------------------------------ templates

export const EMAIL_TEMPLATE = "notification_v1";

/** The kinds the database may e-mail (app.email_notification_kind_allowed, 0060). */
export const EMAIL_NOTIFICATION_KINDS = [
  "certificate_expiry",
  "cohort_ending",
  "training_overdue",
  "overdue_summary",
] as const;
export type EmailNotificationKind = (typeof EMAIL_NOTIFICATION_KINDS)[number];

interface KindText {
  subject: string;
  /** One generic sentence: never a name, title, date or count. */
  line: string;
  action: string;
  /** Page under /org/<slug>/ (the same targets as the in-app links). */
  page: "my-certificates" | "my-training" | "cohorts";
}

const KIND_TEXT: Record<EmailNotificationKind, KindText> = {
  certificate_expiry: {
    subject: "A certificate reminder is waiting in CredentialTrack",
    line: "One of your certificates needs your attention.",
    action: "View my certificates",
    page: "my-certificates",
  },
  cohort_ending: {
    subject: "A training reminder is waiting in CredentialTrack",
    line: "A training you are enrolled in is coming to an end.",
    action: "View my training",
    page: "my-training",
  },
  training_overdue: {
    subject: "You have overdue training in CredentialTrack",
    line: "A training you are enrolled in is past its end date and not yet completed.",
    action: "View my training",
    page: "my-training",
  },
  overdue_summary: {
    subject: "Weekly overdue training summary in CredentialTrack",
    line: "Some learners in your organization have overdue training.",
    action: "View cohorts",
    page: "cohorts",
  },
};

export class EmailTemplateError extends Error {
  constructor(readonly code: "unknown_template" | "unknown_kind" | "invalid_input") {
    super(`E-mail template: ${code}`);
    this.name = "EmailTemplateError";
  }
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** The app's origin: https, or http on localhost (local development). */
function checkedOrigin(appUrl: unknown): string {
  if (typeof appUrl !== "string") throw new EmailTemplateError("invalid_input");
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    throw new EmailTemplateError("invalid_input");
  }
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username || url.password) {
    throw new EmailTemplateError("invalid_input");
  }
  if (url.origin !== appUrl.replace(/\/$/, "")) throw new EmailTemplateError("invalid_input");
  return url.origin;
}

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const FOOTER =
  "You get this e-mail because reminder e-mails are switched on for you in this CredentialTrack " +
  "organization. Everything in it is also shown in the app.";

function html(t: KindText, link: string): string {
  const e = escapeHtml;
  // Table layout and inline styles: readable in common e-mail clients, one column on phones.
  // No images, tracking pixels or external resources.
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<title>${e(t.subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f5f7;">
<div style="display:none;max-height:0;overflow:hidden;">${e(t.line)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f5f7;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#ffffff;border-radius:8px;">
<tr><td style="padding:24px 28px 8px 28px;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:bold;color:#1f2937;">CredentialTrack</td></tr>
<tr><td style="padding:8px 28px 0 28px;font-family:Arial,Helvetica,sans-serif;font-size:20px;line-height:28px;color:#111827;">${e(t.subject)}</td></tr>
<tr><td style="padding:12px 28px 0 28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#374151;">${e(t.line)} Sign in to CredentialTrack to see the details.</td></tr>
<tr><td style="padding:24px 28px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="border-radius:6px;background-color:#1d4ed8;">
<a href="${e(link)}" style="display:inline-block;padding:12px 20px;font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#ffffff;text-decoration:none;">${e(t.action)}</a>
</td></tr></table>
</td></tr>
<tr><td style="padding:0 28px 24px 28px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#6b7280;">If the button does not work, open this link:<br><a href="${e(link)}" style="color:#1d4ed8;word-break:break-all;">${e(link)}</a></td></tr>
<tr><td style="padding:16px 28px 24px 28px;border-top:1px solid #e5e7eb;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#6b7280;">${e(FOOTER)}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
}

/**
 * The notification_v1 e-mail for one allowed kind: subject, text and HTML. Throws
 * EmailTemplateError for anything missing or not valid (the caller records "permanent":
 * nothing was sent). `appUrl`: the web app's origin.
 */
export function renderNotificationEmail(input: {
  template: string;
  kind: string;
  to: string;
  organizationSlug: string;
  appUrl: string;
}): EmailMessage {
  if (input.template !== EMAIL_TEMPLATE) throw new EmailTemplateError("unknown_template");
  if (!Object.hasOwn(KIND_TEXT, input.kind)) throw new EmailTemplateError("unknown_kind");
  if (!isValidRecipient(input.to)) throw new EmailTemplateError("invalid_input");
  if (typeof input.organizationSlug !== "string" || !SLUG.test(input.organizationSlug)) {
    throw new EmailTemplateError("invalid_input");
  }
  const t = KIND_TEXT[input.kind as EmailNotificationKind];
  const link = `${checkedOrigin(input.appUrl)}/org/${input.organizationSlug}/${t.page}`;
  return {
    to: input.to,
    subject: t.subject,
    text:
      `${t.subject}\n\n` +
      `${t.line} Sign in to CredentialTrack to see the details:\n${link}\n\n` +
      `${FOOTER}\n`,
    html: html(t, link),
  };
}
