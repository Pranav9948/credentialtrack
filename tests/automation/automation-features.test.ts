import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTOMATION_FEATURES_OFF_MESSAGE,
  automationFeaturesEnabled,
} from "@/server/automation/features";

/**
 * AUTOMATION_FEATURES (Stage 13 Task 9 closure): scheduled reports and outgoing webhooks need n8n,
 * so until it runs they are hidden and every Server Action refuses before any permission check
 * or database work - a request built by hand gets nothing either.
 */
vi.mock("@/server/authz/org-access", () => ({ checkOrgPermission: vi.fn() }));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));
vi.mock("@/server/log/request", () => ({
  requestLogger: vi.fn(async () => ({ error: vi.fn() })),
}));
vi.mock("@/server/exports/schedules", () => ({
  SCHEDULE_FORBIDDEN: "forbidden",
  createReportSchedule: vi.fn(),
  changeReportSchedule: vi.fn(),
}));
vi.mock("@/server/integrations/webhook-endpoints", () => ({
  createWebhookEndpoint: vi.fn(),
  updateWebhookEndpoint: vi.fn(),
  setWebhookEndpointActive: vi.fn(),
  issueEndpointSigningSecret: vi.fn(),
  revokeEndpointSigningSecret: vi.fn(),
  sendWebhookTest: vi.fn(),
  replayWebhookDelivery: vi.fn(),
}));
// The toolbar's forms are client components: stand-ins that only show they are there.
vi.mock("@/app/org/[slug]/_training/action-form", () => ({
  ActionForm: ({ submitLabel }: { submitLabel: string }) =>
    createElement("button", null, submitLabel),
}));
vi.mock("@/app/org/[slug]/reports/schedule-form", () => ({
  ScheduleReportForm: () => createElement("form", { "data-testid": "schedule" }, "Schedule"),
}));

const { checkOrgPermission } = await import("@/server/authz/org-access");
const schedules = await import("@/server/exports/schedules");
const webhooks = await import("@/server/integrations/webhook-endpoints");
const { scheduleReportAction, changeReportScheduleAction } =
  await import("@/app/org/[slug]/reports/schedule-actions");
const actions =
  await import("@/app/org/[slug]/settings/integrations/[integrationId]/webhooks/actions");
const { ReportExportBar } = await import("@/app/org/[slug]/reports/report-export-bar");

const idle = { status: "idle" as const };
const INT = "00000000-0000-4000-8000-00000000c001";
const EP = "00000000-0000-4000-8000-00000000e001";
const fd = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};

/** All nine Stage 15 Server Actions, with input that would otherwise reach the services. */
const ALL = [
  () =>
    scheduleReportAction(
      "acme",
      "completion",
      {},
      idle,
      fd({ format: "csv", frequency: "weekly", weekday: "1" }),
    ),
  () => changeReportScheduleAction("acme", "00000000-0000-4000-8000-0000000000f1", "pause"),
  () =>
    actions.createWebhookEndpointAction(
      "acme",
      INT,
      idle,
      fd({ url: "https://h.example.com/", eventTypes: "webhook.ping" }),
    ),
  () => actions.updateWebhookEndpointAction("acme", INT, EP, idle, fd({ url: "x" })),
  () => actions.setWebhookEndpointActiveAction("acme", INT, EP, idle, fd({ intent: "enable" })),
  () => actions.issueEndpointSecretAction("acme", INT, EP),
  () => actions.revokeEndpointSecretAction("acme", INT, EP, idle, fd({ secretId: "s" })),
  () => actions.sendWebhookTestAction("acme", INT, EP),
  () => actions.replayWebhookDeliveryAction("acme", INT, EP, idle, fd({ deliveryId: "d" })),
];
const SERVICES = [
  schedules.createReportSchedule,
  schedules.changeReportSchedule,
  webhooks.createWebhookEndpoint,
  webhooks.updateWebhookEndpoint,
  webhooks.setWebhookEndpointActive,
  webhooks.issueEndpointSigningSecret,
  webhooks.revokeEndpointSigningSecret,
  webhooks.sendWebhookTest,
  webhooks.replayWebhookDelivery,
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(checkOrgPermission).mockResolvedValue({ status: "forbidden" } as never);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the AUTOMATION_FEATURES switch", () => {
  it('is on only for exactly "on" (spaces trimmed); unset or anything else is off', () => {
    expect(automationFeaturesEnabled({})).toBe(false);
    for (const off of ["", " ", "off", "ON", "On", "true", "1", "yes", "enabled", "on,off"]) {
      expect(automationFeaturesEnabled({ AUTOMATION_FEATURES: off }), off).toBe(false);
    }
    expect(automationFeaturesEnabled({ AUTOMATION_FEATURES: "on" })).toBe(true);
    expect(automationFeaturesEnabled({ AUTOMATION_FEATURES: " on " })).toBe(true);
  });

  it("is off by default (this test run sets nothing)", () => {
    vi.stubEnv("AUTOMATION_FEATURES", undefined);
    expect(automationFeaturesEnabled()).toBe(false);
  });
});

describe("while AUTOMATION_FEATURES is off", () => {
  beforeEach(() => {
    vi.stubEnv("AUTOMATION_FEATURES", undefined);
  });

  it("every scheduled-report and outgoing-webhook action refuses before any check or database work", async () => {
    for (const action of ALL) {
      expect(await action()).toEqual({ status: "error", message: AUTOMATION_FEATURES_OFF_MESSAGE });
    }
    expect(checkOrgPermission).not.toHaveBeenCalled();
    for (const service of SERVICES) expect(service).not.toHaveBeenCalled();
  });

  it("a wrong value is off too (no half-enabled state)", async () => {
    vi.stubEnv("AUTOMATION_FEATURES", "true");
    for (const action of ALL) {
      expect((await action()).message).toBe(AUTOMATION_FEATURES_OFF_MESSAGE);
    }
    expect(checkOrgPermission).not.toHaveBeenCalled();
  });

  it("the Reports toolbar keeps the exports but has no schedule form", () => {
    const html = renderToStaticMarkup(
      createElement(ReportExportBar, {
        slug: "acme",
        exportable: { report: "completion", query: {} },
      }),
    );
    expect(html).toContain("Export CSV");
    expect(html).toContain("Export PDF");
    expect(html).not.toContain('data-testid="schedule"');
  });
});

describe("while AUTOMATION_FEATURES is on", () => {
  beforeEach(() => {
    vi.stubEnv("AUTOMATION_FEATURES", "on");
  });

  it("the actions go on to the normal permission check (unchanged behaviour)", async () => {
    for (const action of ALL) {
      const result = await action();
      expect(result.status).toBe("error");
      expect(result.message).not.toBe(AUTOMATION_FEATURES_OFF_MESSAGE);
    }
    expect(checkOrgPermission).toHaveBeenCalledTimes(ALL.length);
    for (const service of SERVICES) expect(service).not.toHaveBeenCalled();
  });

  it("the Reports toolbar shows the schedule form again", () => {
    const html = renderToStaticMarkup(
      createElement(ReportExportBar, {
        slug: "acme",
        exportable: { report: "completion", query: {} },
      }),
    );
    expect(html).toContain('data-testid="schedule"');
  });
});
