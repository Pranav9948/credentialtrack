import { afterEach, describe, expect, it, vi } from "vitest";
import { automationEmail, createAutomationHandler } from "@/lambda/automation-api";
import {
  EMAIL_NOTIFICATION_KINDS,
  EmailTemplateError,
  FakeEmailSender,
  checkedOutcome,
  isValidRecipient,
  renderNotificationEmail,
  type EmailOutcome,
  type EmailSender,
} from "@/server/automation/email";
import {
  SesSettingsError,
  classifySesError,
  createSesEmailSender,
  sesEmailSettings,
  type SesSendEmailInput,
  type SesTransport,
} from "@/server/automation/email-ses";
import { createAutomationService, EMAIL_SEND_TIMEOUT_MS } from "@/server/automation/service";
import type { AutomationStore, ClaimedEmail } from "@/server/automation/store";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { captureLogs } from "@/server/log/logger";

/**
 * Stage 15.6: e-mail delivery without any real sending. Templates (generic text + HTML, decision
 * E2), recipient checks, the fake sender, the SES adapter with a fake transport (no AWS SDK, no
 * network), the start-up gate and the send loop of the Automation API.
 */
const APP = "https://app.example.com";
const base = { template: "notification_v1", to: "learner@example.com", organizationSlug: "acme" };

describe("templates (notification_v1)", () => {
  const cases = [
    ["certificate_expiry", "/org/acme/my-certificates", "A certificate reminder is waiting"],
    ["cohort_ending", "/org/acme/my-training", "A training reminder is waiting"],
    ["training_overdue", "/org/acme/my-training", "You have overdue training"],
    ["overdue_summary", "/org/acme/cohorts", "Weekly overdue training summary"],
  ] as const;

  it("covers exactly the kinds the database may e-mail", () => {
    expect(cases.map((c) => c[0]).sort()).toEqual([...EMAIL_NOTIFICATION_KINDS].sort());
  });

  it.each(cases)("%s: subject, text and HTML with the action link", (kind, path, subject) => {
    const m = renderNotificationEmail({ ...base, kind, appUrl: APP });
    expect(m.to).toBe("learner@example.com");
    expect(m.subject).toContain(subject);
    expect(m.text).toContain(`${APP}${path}`);
    expect(m.html).toContain(`href="${APP}${path}"`);
    expect(m.html).toMatch(/^<!DOCTYPE html>/);
    expect(m.html).toContain('name="viewport"');
    // Generic content only (E2): no address, slug-free wording, no images or tracking.
    expect(m.text.replace(`${APP}${path}`, "")).not.toMatch(/acme|learner@|@/);
    expect(m.html).not.toContain("learner@example.com");
    expect(m.html).not.toMatch(/<img|<script|https?:\/\/(?!app\.example\.com)/);
  });

  it("local development may link to http://localhost", () => {
    const m = renderNotificationEmail({
      ...base,
      kind: "training_overdue",
      appUrl: "http://localhost:3000",
    });
    expect(m.text).toContain("http://localhost:3000/org/acme/my-training");
  });

  it.each([
    ["an unknown template", { template: "notification_v2" }, "unknown_template"],
    ["an assessment kind (never e-mailed)", { kind: "assessment_marked" }, "unknown_kind"],
    ["a scheduled report (in-app only, E6)", { kind: "scheduled_report" }, "unknown_kind"],
    ["a missing kind", { kind: undefined }, "unknown_kind"],
    ["a missing address", { to: "" }, "invalid_input"],
    ["a slug with markup", { organizationSlug: 'a"><script>' }, "invalid_input"],
    ["a missing slug", { organizationSlug: undefined }, "invalid_input"],
    ["a plain-http app URL", { appUrl: "http://app.example.com" }, "invalid_input"],
    ["an app URL with a path", { appUrl: "https://app.example.com/x" }, "invalid_input"],
    ["an app URL with credentials", { appUrl: "https://u:p@app.example.com" }, "invalid_input"],
    ["a missing app URL", { appUrl: undefined }, "invalid_input"],
  ])("refuses %s", (_, change, code) => {
    const input = { ...base, kind: "training_overdue", appUrl: APP, ...change } as never;
    expect(() => renderNotificationEmail(input)).toThrow(EmailTemplateError);
    try {
      renderNotificationEmail(input);
    } catch (error) {
      expect((error as EmailTemplateError).code).toBe(code);
    }
  });
});

describe("recipients", () => {
  it.each(["a@example.com", "first.last+tag@sub.example.co.uk", "o'neil@example.org"])(
    "accepts %s",
    (address) => expect(isValidRecipient(address)).toBe(true),
  );
  it.each([
    "",
    "null",
    "undefined",
    "plainaddress",
    "@example.com",
    "a@b",
    "a@localhost",
    "a b@example.com",
    "a@example.com, b@example.com",
    "a@example.com\r\nBcc: x@example.com",
    "Name <a@example.com>",
    ".a@example.com",
    "a.@example.com",
    "a..b@example.com",
    `${"x".repeat(65)}@example.com`,
    `a@${"x".repeat(250)}.com`,
  ])("refuses %j", (address) => expect(isValidRecipient(address)).toBe(false));
  it("refuses anything that is not a string", () => {
    for (const v of [null, undefined, 1, {}, ["a@example.com"]]) {
      expect(isValidRecipient(v)).toBe(false);
    }
  });
});

describe("adapter answers", () => {
  it("'sent' needs a provider message id; anything unreadable is unknown", () => {
    expect(checkedOutcome({ outcome: "sent", providerMessageId: "0100-abc@email.ses" })).toEqual({
      outcome: "sent",
      providerMessageId: "0100-abc@email.ses",
    });
    for (const bad of [
      { outcome: "sent" },
      { outcome: "sent", providerMessageId: "" },
      { outcome: "sent", providerMessageId: "has space" },
      { outcome: "delivered" },
      null,
      "sent",
    ]) {
      expect(checkedOutcome(bad)).toEqual({
        outcome: "unknown",
        errorCode: "invalid_provider_answer",
      });
    }
    expect(checkedOutcome({ outcome: "retryable", errorCode: "Bad Code!" })).toEqual({
      outcome: "retryable",
      errorCode: "provider_error",
    });
  });
});

describe("fake sender", () => {
  it("records each simulated delivery in memory and never sends anything", async () => {
    const sender = new FakeEmailSender();
    const message = renderNotificationEmail({ ...base, kind: "cohort_ending", appUrl: APP });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const answer = await sender.send(message, { deliveryId: "d1", attempt: 1 });
    expect(answer).toMatchObject({
      outcome: "sent",
      providerMessageId: expect.stringMatching(/^fake-/),
    });
    expect(sender.sent).toEqual([message]);
    expect(sender.deliveries).toEqual([{ context: { deliveryId: "d1", attempt: 1 }, message }]);
    expect(sender.sentCount("d1")).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("scripted outcomes are returned and not recorded as sent", async () => {
    const sender = new FakeEmailSender();
    sender.script.push({ outcome: "retryable", errorCode: "provider_throttled" });
    const message = renderNotificationEmail({ ...base, kind: "cohort_ending", appUrl: APP });
    expect(await sender.send(message, { deliveryId: "d1", attempt: 1 })).toEqual({
      outcome: "retryable",
      errorCode: "provider_throttled",
    });
    expect(sender.sentCount("d1")).toBe(0);
  });
});

describe("Amazon SES adapter (fake transport; not enabled)", () => {
  const settings = {
    region: "ap-southeast-2",
    from: "no-reply@example.com",
    configurationSet: null,
  };
  const message = renderNotificationEmail({ ...base, kind: "training_overdue", appUrl: APP });
  const ctx = { deliveryId: "0b6d3f0e-9999-4aaa-8bbb-000000000001", attempt: 2 };

  it("builds one SendEmail request with text + HTML and safe tags; MessageId = sent", async () => {
    const inputs: SesSendEmailInput[] = [];
    const transport: SesTransport = async (input) => {
      inputs.push(input);
      return { MessageId: "0108019abc-def" };
    };
    const sender = createSesEmailSender({
      transport,
      settings: { ...settings, configurationSet: "ct-email" },
    });
    expect(sender.kind).toBe("ses");
    expect(await sender.send(message, ctx)).toEqual({
      outcome: "sent",
      providerMessageId: "0108019abc-def",
    });
    expect(inputs).toEqual([
      {
        FromEmailAddress: "no-reply@example.com",
        Destination: { ToAddresses: ["learner@example.com"] },
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: "UTF-8" },
            Body: {
              Text: { Data: message.text, Charset: "UTF-8" },
              Html: { Data: message.html, Charset: "UTF-8" },
            },
          },
        },
        ConfigurationSetName: "ct-email",
        EmailTags: [
          { Name: "delivery_id", Value: ctx.deliveryId },
          { Name: "attempt", Value: "2" },
        ],
      },
    ]);
  });

  it("never calls SES for an invalid address", async () => {
    const transport = vi.fn<SesTransport>();
    const sender = createSesEmailSender({ transport, settings });
    expect(await sender.send({ ...message, to: "a@b" }, ctx)).toEqual({
      outcome: "permanent",
      errorCode: "invalid_recipient",
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("no MessageId in the answer: unknown (never called sent without proof)", async () => {
    const sender = createSesEmailSender({ transport: async () => ({}), settings });
    expect(await sender.send(message, ctx)).toEqual({
      outcome: "unknown",
      errorCode: "invalid_provider_answer",
    });
  });

  it("a timeout aborts the call and is unknown", async () => {
    let aborted = false;
    const transport: SesTransport = (_input, { abortSignal }) =>
      new Promise((_, reject) =>
        abortSignal.addEventListener("abort", () => {
          aborted = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }),
      );
    const sender = createSesEmailSender({ transport, settings, timeoutMs: 10 });
    expect(await sender.send(message, ctx)).toEqual({
      outcome: "unknown",
      errorCode: "provider_timeout",
    });
    expect(aborted).toBe(true);
  });

  const err = (name: string, status?: number) =>
    Object.assign(new Error("x"), { name, $metadata: { httpStatusCode: status } });
  it.each<[string, unknown, EmailOutcome]>([
    [
      "throttled",
      err("TooManyRequestsException", 429),
      { outcome: "retryable", errorCode: "provider_throttled" },
    ],
    [
      "daily quota",
      err("LimitExceededException", 400),
      { outcome: "retryable", errorCode: "provider_limit" },
    ],
    [
      "sending paused",
      err("SendingPausedException", 400),
      { outcome: "retryable", errorCode: "provider_paused" },
    ],
    [
      "rejected",
      err("MessageRejected", 400),
      { outcome: "permanent", errorCode: "provider_rejected" },
    ],
    [
      "sender not verified",
      err("MailFromDomainNotVerifiedException", 400),
      { outcome: "permanent", errorCode: "provider_sender_not_verified" },
    ],
    [
      "account suspended",
      err("AccountSuspendedException", 400),
      { outcome: "permanent", errorCode: "provider_account_suspended" },
    ],
    [
      "bad request",
      err("BadRequestException", 400),
      { outcome: "permanent", errorCode: "provider_bad_request" },
    ],
    [
      "unknown 403",
      err("AccessDenied", 403),
      { outcome: "permanent", errorCode: "provider_refused" },
    ],
    [
      "unknown 429",
      err("Whatever", 429),
      { outcome: "retryable", errorCode: "provider_throttled" },
    ],
    [
      "server error",
      err("InternalFailure", 500),
      { outcome: "unknown", errorCode: "provider_error" },
    ],
    [
      "service unavailable",
      err("ServiceUnavailable", 503),
      { outcome: "unknown", errorCode: "provider_error" },
    ],
    [
      "request timeout 408",
      err("RequestTimeout", 408),
      { outcome: "unknown", errorCode: "provider_error" },
    ],
    [
      "network error",
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      { outcome: "unknown", errorCode: "provider_error" },
    ],
    ["timeout", err("TimeoutError"), { outcome: "unknown", errorCode: "provider_timeout" }],
    ["nothing at all", undefined, { outcome: "unknown", errorCode: "provider_error" }],
  ])("classifies %s", async (_, error, expected) => {
    expect(classifySesError(error)).toEqual(expected);
    const sender = createSesEmailSender({
      transport: async () => {
        throw error;
      },
      settings,
    });
    expect(await sender.send(message, ctx)).toEqual(expected);
  });

  it("settings: region, sender address and the optional configuration set are checked", () => {
    const ok = {
      AUTOMATION_SES_REGION: "ap-southeast-2",
      AUTOMATION_EMAIL_FROM: "no-reply@example.com",
    };
    expect(sesEmailSettings(ok)).toEqual({ ...settings });
    expect(sesEmailSettings({ ...ok, AUTOMATION_SES_CONFIGURATION_SET: "ct-email" })).toMatchObject(
      {
        configurationSet: "ct-email",
      },
    );
    for (const [bad, setting] of [
      [{ ...ok, AUTOMATION_SES_REGION: "" }, "AUTOMATION_SES_REGION"],
      [{ ...ok, AUTOMATION_SES_REGION: "sydney" }, "AUTOMATION_SES_REGION"],
      [
        { ...ok, AUTOMATION_EMAIL_FROM: "CredentialTrack <x@example.com>" },
        "AUTOMATION_EMAIL_FROM",
      ],
      [{ ...ok, AUTOMATION_SES_CONFIGURATION_SET: "bad set!" }, "AUTOMATION_SES_CONFIGURATION_SET"],
    ] as const) {
      expect(() => sesEmailSettings(bad)).toThrow(SesSettingsError);
      expect(() => sesEmailSettings(bad)).toThrow(setting);
    }
  });
});

describe("the e-mail gate at start-up", () => {
  const open = { AUTOMATION_EMAIL_ALLOWED: "true", AUTOMATION_APP_URL: "http://localhost:3000" };
  const ses = {
    AUTOMATION_EMAIL_PROVIDER: "ses",
    AUTOMATION_SES_REGION: "ap-southeast-2",
    AUTOMATION_EMAIL_FROM: "no-reply@example.com",
  };

  it("is closed by default and for anything but exactly 'true'", () => {
    for (const value of [undefined, "", "false", "TRUE", "1", "yes", "on"]) {
      expect(
        automationEmail({ AUTOMATION_EMAIL_ALLOWED: value, AUTOMATION_APP_URL: APP }),
      ).toBeNull();
    }
    // Closed: even an SES provider setting does nothing.
    expect(automationEmail({ ...ses, NODE_ENV: "production" })).toBeNull();
  });

  it("open locally: the fake sender (never sends anything)", () => {
    const gate = automationEmail(open);
    expect(gate?.sender).toBeInstanceOf(FakeEmailSender);
    expect(gate?.sender.kind).toBe("fake");
    expect(automationEmail({ ...open, AUTOMATION_EMAIL_PROVIDER: "fake" })?.sender.kind).toBe(
      "fake",
    );
  });

  it("production refuses to start with the gate open, whatever the provider", () => {
    for (const extra of [{}, { AUTOMATION_EMAIL_PROVIDER: "fake" }, ses]) {
      expect(() =>
        automationEmail({ ...open, AUTOMATION_APP_URL: APP, NODE_ENV: "production", ...extra }),
      ).toThrow(/AUTOMATION_EMAIL_ALLOWED must stay off/);
    }
  });

  it("SES is refused everywhere until it is approved (settings are checked first)", () => {
    expect(() => automationEmail({ ...open, ...ses })).toThrow(/SES adapter is not enabled/);
    expect(() => automationEmail({ ...open, ...ses, AUTOMATION_EMAIL_FROM: "" })).toThrow(
      /AUTOMATION_EMAIL_FROM/,
    );
    expect(() => automationEmail({ ...open, AUTOMATION_EMAIL_PROVIDER: "smtp" })).toThrow(
      /AUTOMATION_EMAIL_PROVIDER/,
    );
  });

  it("a refused start answers 503 and logs the setting's name only", async () => {
    const env = { ...open, AUTOMATION_APP_URL: APP, NODE_ENV: "production" };
    const handler = createAutomationHandler(async () => {
      automationEmail(env);
      throw new Error("not reached");
    });
    const { result, text } = await captureLogs(() =>
      handler({ routeKey: "GET /automation/v1/health", requestContext: { requestId: "r1" } }),
    );
    expect(result.statusCode).toBe(503);
    expect(text).toContain('"code":"AUTOMATION_EMAIL_ALLOWED"');
    expect(text).not.toContain(APP);
  });
});

// ------------------------------------------------------------------- the send loop (service)

const CLIENT = "7automationclientid0000000";
const claimed = (n: number, over: Partial<ClaimedEmail> = {}): ClaimedEmail => ({
  emailId: `0b6d3f0e-9999-4aaa-8bbb-${String(n).padStart(12, "0")}`,
  claimToken: "0b6d3f0e-6666-4aaa-8bbb-000000000006",
  attempt: 1,
  organizationSlug: "acme",
  recipientEmail: `secret.person${n}@example.com`,
  notificationKind: "training_overdue",
  template: "notification_v1",
  ...over,
});

function emailService(emails: ClaimedEmail[], sender: EmailSender) {
  const recorded: { emailId: string; outcome: string; errorCode: string | null }[] = [];
  let claims = 0;
  const store = {
    ping: async () => {},
    beginJob: async () => ({ runId: "r", execution: 1, state: "started" as const, result: null }),
    runFencedJob: async () => ({
      finished: true,
      batch: { counts: { checked: emails.length, queued: emails.length }, more: false },
    }),
    failJob: async () => true,
    claimEmails: async () => (claims++ === 0 ? emails : []),
    recordEmailResult: async (input: {
      emailId: string;
      outcome: string;
      errorCode: string | null;
    }) => {
      recorded.push({ emailId: input.emailId, outcome: input.outcome, errorCode: input.errorCode });
      const status = {
        sent: "sent",
        retryable: "retrying",
        permanent: "failed",
        unknown: "unknown",
      }[input.outcome];
      return { status: status! };
    },
  } as unknown as AutomationStore;
  const service = createAutomationService({
    store,
    edge: new FakeEdgeStore(),
    automationClientId: CLIENT,
    kms: null,
    email: { sender, appUrl: APP },
  });
  const handler = createAutomationHandler(async () => service);
  const runJob = () =>
    handler({
      routeKey: "POST /automation/v1/jobs/{job}/run",
      pathParameters: { job: "notification-emails" },
      headers: {
        "content-type": "application/json",
        "idempotency-key": "notification-emails:2026-12-19T06:00:1",
      },
      body: "{}",
      requestContext: {
        requestId: "r1",
        authorizer: {
          lambda: {
            clientId: CLIENT,
            scopes: "automation.jobs",
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          },
        },
      },
    });
  return { recorded, runJob };
}

describe("Automation API: sending notification e-mails", () => {
  afterEach(() => vi.useRealTimers());

  it("sends valid e-mails; refuses a missing or invalid address and a bad template without sending", async () => {
    const sender = new FakeEmailSender();
    const emails = [
      claimed(1),
      claimed(2, { recipientEmail: "" }), // users.email is NULL (not verified)
      claimed(3, { recipientEmail: "a@example.com\r\nBcc: x@example.com" }),
      claimed(4, { notificationKind: "assessment_marked" }),
      claimed(5, { organizationSlug: "" }),
      claimed(6, { notificationKind: "overdue_summary" }),
    ];
    const { recorded, runJob } = emailService(emails, sender);
    const answer = await runJob();
    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body).counts).toMatchObject({ emailsSent: 2, emailsFailed: 4 });
    expect(recorded.map((r) => `${r.outcome}:${r.errorCode}`)).toEqual([
      "sent:null",
      "permanent:invalid_recipient",
      "permanent:invalid_recipient",
      "permanent:template_error",
      "permanent:template_error",
      "sent:null",
    ]);
    expect(sender.deliveries.map((d) => d.context.deliveryId)).toEqual([
      emails[0].emailId,
      emails[5].emailId,
    ]);
    expect(sender.deliveries[1].message.text).toContain(`${APP}/org/acme/cohorts`);
  });

  it("a provider that hangs: unknown after the send timeout (never resent)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sender: EmailSender = { kind: "fake", send: () => new Promise(() => {}) };
    const { recorded, runJob } = emailService([claimed(1)], sender);
    const pending = runJob();
    await vi.advanceTimersByTimeAsync(EMAIL_SEND_TIMEOUT_MS);
    expect((await pending).statusCode).toBe(200);
    expect(recorded).toEqual([
      { emailId: claimed(1).emailId, outcome: "unknown", errorCode: "provider_timeout" },
    ]);
  });

  it("provider failures are recorded as the adapter classified them; 'sent' without an id is unknown", async () => {
    const answers: EmailOutcome[] = [
      { outcome: "retryable", errorCode: "provider_throttled" },
      { outcome: "permanent", errorCode: "provider_rejected" },
      { outcome: "sent" } as never,
    ];
    const sender: EmailSender = { kind: "fake", send: async () => answers.shift()! };
    const { recorded, runJob } = emailService([claimed(1), claimed(2), claimed(3)], sender);
    await runJob();
    expect(recorded.map((r) => `${r.outcome}:${r.errorCode}`)).toEqual([
      "retryable:provider_throttled",
      "permanent:provider_rejected",
      "unknown:invalid_provider_answer",
    ]);
  });

  it("logs and the answer to n8n hold no address, subject, text, link or token", async () => {
    const sender: EmailSender = {
      kind: "fake",
      send: async () => {
        throw new Error("boom secret.person2@example.com");
      },
    };
    const emails = [claimed(1), claimed(2)];
    const { runJob } = emailService(emails, sender);
    const { result, text } = await captureLogs(runJob);
    const everything = `${text}\n${result.body}`;
    expect(everything).not.toMatch(/@example\.com|secret\.person/);
    expect(everything).not.toMatch(/overdue training in CredentialTrack|\/org\/acme|Sign in/);
    expect(everything).not.toContain(emails[0].claimToken);
    expect(JSON.parse(result.body).counts).toMatchObject({ emailsUnknown: 2 });
  });
});
