import { refresh } from "next/cache";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  archiveIntegrationAction,
  createIntegrationAction,
  issueApiCredentialAction,
  issueSigningSecretAction,
  replayEventAction,
  revokeApiCredentialAction,
  updateIntegrationAction,
} from "@/app/org/[slug]/settings/integrations/actions";
import { checkOrgPermission } from "@/server/authz/org-access";
import { RuleViolationError, UnavailableError } from "@/server/errors";
import * as admin from "@/server/integrations/admin";
import { replayEvent } from "@/server/integrations/event-replay";

/** Integrations Server Actions (Stage 13.2): permission re-check, messages, one-time values. */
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
vi.mock("@/server/integrations/admin", () => ({
  archiveIntegration: vi.fn(),
  createIntegration: vi.fn(),
  disableIntegration: vi.fn(),
  enableIntegration: vi.fn(),
  finishApiCredentialRotation: vi.fn(),
  issueApiCredential: vi.fn(),
  issueSigningSecret: vi.fn(),
  reassignIntegration: vi.fn(),
  retryCleanupTask: vi.fn(),
  revokeApiCredential: vi.fn(),
  revokeSigningSecret: vi.fn(),
  rotateApiCredentialSecret: vi.fn(),
  syncApiClients: vi.fn(),
  updateIntegration: vi.fn(),
}));

vi.mock("@/server/integrations/event-replay", () => ({ replayEvent: vi.fn() }));

const ACCESS = {
  status: "ok" as const,
  user: { id: "00000000-0000-4000-8000-0000000000a2", sub: "s", email: "a@x.example", name: "A" },
  org: { id: "00000000-0000-4000-8000-000000001001", slug: "northwind", name: "Northwind" },
  role: "admin" as const,
};
const CALLER = { user: ACCESS.user, org: ACCESS.org, role: ACCESS.role };
const ID = "00000000-0000-4000-8000-00000000c001";
const idle = { status: "idle" as const };
const fd = (fields: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    for (const value of Array.isArray(v) ? v : [v]) f.append(k, value);
  }
  return f;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(checkOrgPermission).mockResolvedValue(ACCESS);
});

describe("integrations actions", () => {
  it.each([
    ["forbidden", "Only owners and admins can manage integrations."],
    ["not-found", "Organization not found."],
    ["suspended", "This organization is suspended."],
  ] as const)(
    "refuses when the permission check says %s (nothing is called)",
    async (status, message) => {
      vi.mocked(checkOrgPermission).mockResolvedValue({ status } as never);
      const result = await issueApiCredentialAction("northwind", ID);
      expect(checkOrgPermission).toHaveBeenCalledWith("northwind", "integrations:manage");
      expect(result).toEqual({ status: "error", message });
      expect(admin.issueApiCredential).not.toHaveBeenCalled();
    },
  );

  it("signed-out callers are sent to sign in", async () => {
    vi.mocked(checkOrgPermission).mockResolvedValue({ status: "unauthenticated" } as never);
    await expect(issueSigningSecretAction("northwind", ID)).rejects.toThrow(
      "REDIRECT:/auth/login?returnTo=%2Forg%2Fnorthwind%2Fsettings%2Fintegrations",
    );
  });

  it("create passes the form values and opens the new integration", async () => {
    vi.mocked(admin.createIntegration).mockResolvedValue({ id: ID });
    await expect(
      createIntegrationAction(
        "northwind",
        idle,
        fd({ name: "HR", scopes: ["members.read", "events.read"], eventTypes: ["ping"] }),
      ),
    ).rejects.toThrow(`REDIRECT:/org/northwind/settings/integrations/${ID}`);
    expect(admin.createIntegration).toHaveBeenCalledWith(CALLER, {
      name: "HR",
      scopes: ["members.read", "events.read"],
      eventTypes: ["ping"],
    });
  });

  it("issuing returns the credential once, in the response only", async () => {
    vi.mocked(admin.issueApiCredential).mockResolvedValue({
      clientId: "abc123",
      clientSecret: "s3cr3t-value",
      scopes: ["members.read"],
    });
    const result = await issueApiCredentialAction("northwind", ID);
    expect(result.status).toBe("success");
    expect(result.oneTime?.values).toEqual([
      { label: "Client ID", value: "abc123", secret: false },
      { label: "Client secret", value: "s3cr3t-value", secret: true },
    ]);
    expect(result.oneTime?.note).toMatch(/shown only once/);
  });

  it("service errors become their safe message; nothing secret is returned", async () => {
    vi.mocked(admin.issueApiCredential).mockRejectedValue(
      new UnavailableError("The credential service did not answer. No API credential was issued."),
    );
    const result = await issueApiCredentialAction("northwind", ID);
    expect(result).toEqual({
      status: "error",
      message: "The credential service did not answer. No API credential was issued.",
      fieldErrors: undefined,
    });
    expect(result.oneTime).toBeUndefined();
  });

  it("unexpected errors are logged and shown generically", async () => {
    vi.mocked(admin.issueSigningSecret).mockRejectedValue(new Error("boom"));
    const result = await issueSigningSecretAction("northwind", ID);
    expect(result).toEqual({ status: "error", message: "Something went wrong. Please try again." });
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("a revoke whose Cognito clean-up is pending is a warning, not a plain success", async () => {
    vi.mocked(admin.revokeApiCredential).mockResolvedValue({
      revoked: true,
      cleanup: { status: "partial", deleted: 0, repaired: 0, failed: 1 },
    });
    const result = await revokeApiCredentialAction("northwind", ID, idle, fd({ clientId: "abc" }));
    expect(result.status).toBe("warning");
    expect(result.message).toMatch(/revoked/);
    expect(result.message).toMatch(/not finished yet/);
    expect(admin.revokeApiCredential).toHaveBeenCalledWith(CALLER, ID, "abc");

    vi.mocked(admin.revokeApiCredential).mockResolvedValue({
      revoked: true,
      cleanup: { status: "done", deleted: 1, repaired: 0, failed: 0 },
    });
    expect(
      (await revokeApiCredentialAction("northwind", ID, idle, fd({ clientId: "abc" }))).status,
    ).toBe("success");
  });

  it("a scope change whose Cognito sync failed is a warning", async () => {
    vi.mocked(admin.updateIntegration).mockResolvedValue({
      sync: { status: "failed", failed: 1, total: 2 },
    });
    const result = await updateIntegrationAction(
      "northwind",
      ID,
      idle,
      fd({ name: "HR", scopes: ["members.read"] }),
    );
    expect(result.status).toBe("warning");
    expect(result.message).toMatch(/1 of 2 API credentials could not be updated/);
  });

  it("archive needs the typed confirmation", async () => {
    const refused = await archiveIntegrationAction("northwind", ID, idle, fd({ confirm: "yes" }));
    expect(refused.status).toBe("error");
    expect(refused.fieldErrors).toEqual({ confirm: "Type archive to confirm." });
    expect(admin.archiveIntegration).not.toHaveBeenCalled();

    vi.mocked(admin.archiveIntegration).mockResolvedValue({
      status: "done",
      deleted: 1,
      repaired: 0,
      failed: 0,
    });
    const done = await archiveIntegrationAction("northwind", ID, idle, fd({ confirm: "archive" }));
    expect(done.status).toBe("success");
  });

  it("database rule messages are shown as they are", async () => {
    vi.mocked(admin.issueApiCredential).mockRejectedValue(
      new RuleViolationError("Two API credentials exist already. Revoke one first."),
    );
    const result = await issueApiCredentialAction("northwind", ID);
    expect(result.message).toBe("Two API credentials exist already. Revoke one first.");
  });
});

/** Stage 13.6 Gate 4 (T21). */
describe("replayEventAction", () => {
  // What a browser can send: the three bound values, then the form.
  const call = (fields: Record<string, string> = {}) =>
    (replayEventAction as (...args: unknown[]) => ReturnType<typeof replayEventAction>)(
      "northwind",
      ID,
      2,
      idle,
      fd(fields),
    );

  it("replays for the checked caller and refreshes the page", async () => {
    expect(await call()).toEqual({
      status: "success",
      message: "The event was put back in the queue.",
    });
    expect(checkOrgPermission).toHaveBeenCalledWith("northwind", "integrations:manage");
    expect(replayEvent).toHaveBeenCalledExactlyOnceWith(CALLER, { eventId: ID, shownReplayNo: 2 });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("ignores an organization, user or role sent by the browser", async () => {
    await call({ organizationId: "x", orgId: "x", userId: "x", role: "owner", shownReplayNo: "9" });
    expect(replayEvent).toHaveBeenCalledExactlyOnceWith(CALLER, { eventId: ID, shownReplayNo: 2 });
  });

  it.each(["forbidden", "not-found", "suspended"] as const)(
    "permission check says %s: the service is not called",
    async (status) => {
      vi.mocked(checkOrgPermission).mockResolvedValue({ status } as never);
      expect((await call()).status).toBe("error");
      expect(replayEvent).not.toHaveBeenCalled();
    },
  );

  it.each(["unauthenticated", "stale-session"] as const)("%s: sign in", async (status) => {
    vi.mocked(checkOrgPermission).mockResolvedValue({ status } as never);
    await expect(call()).rejects.toThrow("REDIRECT:/auth/login?returnTo=");
    expect(replayEvent).not.toHaveBeenCalled();
  });

  it("shows a refusal and the current state; hides an unexpected error", async () => {
    vi.mocked(replayEvent).mockRejectedValueOnce(new RuleViolationError("Already waiting."));
    expect(await call()).toMatchObject({ status: "error", message: "Already waiting." });
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.mocked(replayEvent).mockRejectedValueOnce(new Error("event_not_replayable SECRETMARK"));
    expect(await call()).toEqual({
      status: "error",
      message: "Something went wrong. Please try again.",
    });
  });
});
