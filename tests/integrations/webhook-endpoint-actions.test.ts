import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWebhookEndpointAction,
  issueEndpointSecretAction,
  replayWebhookDeliveryAction,
  revokeEndpointSecretAction,
  sendWebhookTestAction,
  setWebhookEndpointActiveAction,
  updateWebhookEndpointAction,
} from "@/app/org/[slug]/settings/integrations/[integrationId]/webhooks/actions";
import { checkOrgPermission } from "@/server/authz/org-access";
import { ValidationError } from "@/server/errors";
import * as svc from "@/server/integrations/webhook-endpoints";

/** Stage 15.8 Server Actions: permission re-check first, messages, the one-time secret. */
vi.mock("@/server/authz/org-access", () => ({ checkOrgPermission: vi.fn() }));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));
const logError = vi.fn();
vi.mock("@/server/log/request", () => ({
  requestLogger: vi.fn(async () => ({ error: logError })),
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

const ACCESS = {
  status: "ok" as const,
  user: { id: "00000000-0000-4000-8000-0000000000a2", sub: "s", email: "a@x.example", name: "A" },
  org: { id: "00000000-0000-4000-8000-000000001001", slug: "northwind", name: "Northwind" },
  role: "admin" as const,
};
const CALLER = { user: ACCESS.user, org: ACCESS.org, role: ACCESS.role };
const INT = "00000000-0000-4000-8000-00000000c001";
const EP = "00000000-0000-4000-8000-00000000e001";
const idle = { status: "idle" as const };
const fd = (fields: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    for (const value of Array.isArray(v) ? v : [v]) f.append(k, value);
  }
  return f;
};

/** Every action, called with harmless input. */
const ALL = [
  () =>
    createWebhookEndpointAction(
      "northwind",
      INT,
      idle,
      fd({ url: "https://h.example.com/", eventTypes: ["webhook.ping"] }),
    ),
  () => updateWebhookEndpointAction("northwind", INT, EP, idle, fd({ url: "x", eventTypes: [] })),
  () => setWebhookEndpointActiveAction("northwind", INT, EP, idle, fd({ intent: "disable" })),
  () => issueEndpointSecretAction("northwind", INT, EP),
  () => revokeEndpointSecretAction("northwind", INT, EP, idle, fd({ secretId: "s" })),
  () => sendWebhookTestAction("northwind", INT, EP),
  () => replayWebhookDeliveryAction("northwind", INT, EP, idle, fd({ deliveryId: "d" })),
];
const SERVICE = [
  svc.createWebhookEndpoint,
  svc.updateWebhookEndpoint,
  svc.setWebhookEndpointActive,
  svc.issueEndpointSigningSecret,
  svc.revokeEndpointSigningSecret,
  svc.sendWebhookTest,
  svc.replayWebhookDelivery,
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(checkOrgPermission).mockResolvedValue(ACCESS);
  // These tests are about the actions themselves: with AUTOMATION_FEATURES on (off: see
  // tests/automation/automation-features.test.ts).
  vi.stubEnv("AUTOMATION_FEATURES", "on");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("outgoing webhook actions", () => {
  it.each([
    ["forbidden", "Only owners and admins can manage webhooks."],
    ["not-found", "Organization not found."],
    ["suspended", "This organization is suspended."],
  ] as const)(
    "every action refuses when the check says %s and calls nothing",
    async (status, message) => {
      vi.mocked(checkOrgPermission).mockResolvedValue({ status } as never);
      for (const action of ALL) {
        expect(await action()).toEqual({ status: "error", message });
      }
      expect(checkOrgPermission).toHaveBeenCalledTimes(ALL.length);
      for (const call of vi.mocked(checkOrgPermission).mock.calls) {
        expect(call).toEqual(["northwind", "integrations:manage"]);
      }
      for (const fn of SERVICE) expect(fn).not.toHaveBeenCalled();
    },
  );

  it("signed-out callers are sent to sign in (nothing is called)", async () => {
    vi.mocked(checkOrgPermission).mockResolvedValue({ status: "unauthenticated" } as never);
    await expect(issueEndpointSecretAction("northwind", INT, EP)).rejects.toThrow(
      /^REDIRECT:\/auth\/login/,
    );
    expect(svc.issueEndpointSigningSecret).not.toHaveBeenCalled();
  });

  it("create passes the form values and the checked caller", async () => {
    vi.mocked(svc.createWebhookEndpoint).mockResolvedValue({ id: EP });
    const result = await createWebhookEndpointAction(
      "northwind",
      INT,
      idle,
      fd({
        url: "https://hooks.example.com/ct",
        eventTypes: ["webhook.ping", "certificate.issued"],
      }),
    );
    expect(svc.createWebhookEndpoint).toHaveBeenCalledWith(CALLER, INT, {
      url: "https://hooks.example.com/ct",
      eventTypes: ["webhook.ping", "certificate.issued"],
    });
    expect(result.status).toBe("success");
    expect(result.oneTime).toBeUndefined();
  });

  it("field messages of a refused address are returned to the form", async () => {
    vi.mocked(svc.updateWebhookEndpoint).mockRejectedValue(
      new ValidationError("Use a host name, not an IP address.", {
        fieldErrors: { url: "Use a host name, not an IP address." },
      }),
    );
    const result = await updateWebhookEndpointAction(
      "northwind",
      INT,
      EP,
      idle,
      fd({ url: "https://10.0.0.1/", eventTypes: ["webhook.ping"] }),
    );
    expect(result).toEqual({
      status: "error",
      message: "Use a host name, not an IP address.",
      fieldErrors: { url: "Use a host name, not an IP address." },
    });
    expect(logError).not.toHaveBeenCalled();
  });

  it("a new secret is returned once, in the response only", async () => {
    vi.mocked(svc.issueEndpointSigningSecret).mockResolvedValue({
      secret: "whsec_TEST-ONLY-VALUE",
      secretId: "s1",
      version: 2,
      rotated: true,
    });
    const result = await issueEndpointSecretAction("northwind", INT, EP);
    expect(result.status).toBe("success");
    expect(result.message).toBe("Signing secret version 2 created.");
    expect(result.message).not.toContain("whsec_");
    expect(result.oneTime?.values).toEqual([
      { label: "Signing secret", value: "whsec_TEST-ONLY-VALUE", secret: true },
    ]);
    expect(result.oneTime?.note).toMatch(/7 days/);
  });

  it("unexpected errors: generic message, logged without form values", async () => {
    vi.mocked(svc.replayWebhookDelivery).mockRejectedValue(new Error("boom https://x"));
    const result = await replayWebhookDeliveryAction(
      "northwind",
      INT,
      EP,
      idle,
      fd({ deliveryId: "d1" }),
    );
    expect(result).toEqual({ status: "error", message: "Something went wrong. Please try again." });
    expect(logError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logError.mock.calls[0][1])).not.toContain("d1");
  });

  it("enable/disable follows the intent field", async () => {
    await setWebhookEndpointActiveAction("northwind", INT, EP, idle, fd({ intent: "enable" }));
    await setWebhookEndpointActiveAction("northwind", INT, EP, idle, fd({ intent: "disable" }));
    expect(vi.mocked(svc.setWebhookEndpointActive).mock.calls.map((c) => c[3])).toEqual([
      true,
      false,
    ]);
  });
});
