"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { checkOrgPermission, type OrgAccess } from "@/server/authz/org-access";
import {
  AUTOMATION_FEATURES_OFF_MESSAGE,
  automationFeaturesEnabled,
} from "@/server/automation/features";
import { AppError } from "@/server/errors";
import {
  createWebhookEndpoint,
  issueEndpointSigningSecret,
  replayWebhookDelivery,
  revokeEndpointSigningSecret,
  sendWebhookTest,
  setWebhookEndpointActive,
  updateWebhookEndpoint,
} from "@/server/integrations/webhook-endpoints";
import { requestLogger } from "@/server/log/request";
import type { IntegrationActionState } from "../../actions";

/**
 * Outgoing webhook actions (Stage 15.8). Every action re-checks integrations:manage (owner or
 * admin) on the server before anything else; the server module checks the role again and the
 * database functions check it a third time. Hiding buttons is never the protection.
 *
 * A new signing secret travels ONLY in the action's response (`oneTime`), never in a URL, a
 * cookie, the page data or a log. Errors are logged by name with the redacting serializer,
 * never with the address or form values. While AUTOMATION_FEATURES is off, every action refuses
 * before the permission check.
 */

type Outcome = Omit<IntegrationActionState, "status"> & { status?: "success" | "warning" };

async function authorize(
  slug: string,
  integrationId: string,
): Promise<OrgAccess | IntegrationActionState> {
  const result = await checkOrgPermission(slug, "integrations:manage");
  switch (result.status) {
    case "ok":
      return { user: result.user, org: result.org, role: result.role };
    case "unauthenticated":
    case "stale-session":
      redirect(
        `/auth/login?returnTo=${encodeURIComponent(`/org/${slug}/settings/integrations/${integrationId}`)}`,
      );
    case "not-found":
      return { status: "error", message: "Organization not found." };
    case "suspended":
      return { status: "error", message: "This organization is suspended." };
    case "forbidden":
      return { status: "error", message: "Only owners and admins can manage webhooks." };
  }
}

const isAccess = (v: OrgAccess | IntegrationActionState): v is OrgAccess => "org" in v;

async function run(
  slug: string,
  integrationId: string,
  action: string,
  operation: (access: OrgAccess) => Promise<Outcome>,
): Promise<IntegrationActionState> {
  if (!automationFeaturesEnabled()) {
    return { status: "error", message: AUTOMATION_FEATURES_OFF_MESSAGE };
  }
  const access = await authorize(slug, integrationId);
  if (!isAccess(access)) return access;
  try {
    const outcome = await operation(access);
    refresh();
    return { ...outcome, status: outcome.status ?? "success" };
  } catch (error) {
    if (error instanceof AppError) {
      refresh();
      return { status: "error", message: error.message, fieldErrors: error.fieldErrors };
    }
    (await requestLogger({ action, slug })).error({ err: error }, "Webhook action failed");
    return { status: "error", message: "Something went wrong. Please try again." };
  }
}

const text = (formData: FormData, name: string) => {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
};

const endpointInput = (formData: FormData) => ({
  url: text(formData, "url"),
  eventTypes: formData.getAll("eventTypes").filter((v) => typeof v === "string"),
});

export async function createWebhookEndpointAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, integrationId, "createWebhookEndpoint", async (access) => {
    await createWebhookEndpoint(access, integrationId, endpointInput(formData));
    return {
      message:
        "Endpoint added. Open it (Manage) and create a signing secret: nothing is sent before.",
    };
  });
}

export async function updateWebhookEndpointAction(
  slug: string,
  integrationId: string,
  endpointId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, integrationId, "updateWebhookEndpoint", async (access) => {
    const { urlChanged } = await updateWebhookEndpoint(
      access,
      integrationId,
      endpointId,
      endpointInput(formData),
    );
    return {
      message: urlChanged
        ? "Saved. Deliveries still waiting for the old address were cancelled; you can send them again below."
        : "Saved.",
    };
  });
}

export async function setWebhookEndpointActiveAction(
  slug: string,
  integrationId: string,
  endpointId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, integrationId, "setWebhookEndpointActive", async (access) => {
    const enable = text(formData, "intent") === "enable";
    await setWebhookEndpointActive(access, integrationId, endpointId, enable);
    return {
      message: enable
        ? "Endpoint enabled. Waiting deliveries are sent again."
        : "Endpoint disabled. Nothing is sent to it until it is enabled again.",
    };
  });
}

export async function issueEndpointSecretAction(
  slug: string,
  integrationId: string,
  endpointId: string,
): Promise<IntegrationActionState> {
  return run(slug, integrationId, "issueEndpointSecret", async (access) => {
    const issued = await issueEndpointSigningSecret(access, integrationId, endpointId);
    return {
      message: `Signing secret version ${issued.version} created.`,
      oneTime: {
        title: `Webhook signing secret (version ${issued.version})`,
        values: [{ label: "Signing secret", value: issued.secret, secret: true }],
        note: issued.rotated
          ? "Copy the signing secret now and add it to the receiving system. It is shown only once. For 7 days each request is signed with both the new and the previous secret."
          : "Copy the signing secret now and add it to the receiving system. It is shown only once and cannot be retrieved later.",
      },
    };
  });
}

export async function revokeEndpointSecretAction(
  slug: string,
  integrationId: string,
  endpointId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, integrationId, "revokeEndpointSecret", async (access) => {
    await revokeEndpointSigningSecret(
      access,
      integrationId,
      endpointId,
      text(formData, "secretId"),
    );
    return { message: "Signing secret revoked. It no longer signs any request." };
  });
}

export async function sendWebhookTestAction(
  slug: string,
  integrationId: string,
  endpointId: string,
): Promise<IntegrationActionState> {
  return run(slug, integrationId, "sendWebhookTest", async (access) => {
    await sendWebhookTest(access, integrationId, endpointId);
    return { message: "Test queued. It appears in the delivery log below." };
  });
}

export async function replayWebhookDeliveryAction(
  slug: string,
  integrationId: string,
  endpointId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, integrationId, "replayWebhookDelivery", async (access) => {
    await replayWebhookDelivery(access, integrationId, endpointId, text(formData, "deliveryId"));
    return { message: "Delivery queued again (same delivery ID)." };
  });
}
