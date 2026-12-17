"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { checkOrgPermission, type OrgAccess } from "@/server/authz/org-access";
import { AppError, ValidationError } from "@/server/errors";
import {
  archiveIntegration,
  createIntegration,
  disableIntegration,
  enableIntegration,
  finishApiCredentialRotation,
  issueApiCredential,
  issueSigningSecret,
  reassignIntegration,
  retryCleanupTask,
  retrySecretOperation,
  revokeApiCredential,
  revokeSigningSecret,
  rotateApiCredentialSecret,
  syncApiClients,
  updateIntegration,
  type CleanupSummary,
  type CognitoSyncResult,
} from "@/server/integrations/admin";
import { replayEvent } from "@/server/integrations/event-replay";
import { requestLogger } from "@/server/log/request";

/**
 * Integrations admin actions (Stage 13.2). Every action re-checks integrations:manage
 * (Owner/Admin) on the server; the database functions check it again.
 *
 * One-time credentials travel ONLY in the action's response (`oneTime`): they are never put in
 * a URL, a cookie, the page data or a log, and cannot be fetched again.
 */
export interface OneTimeValue {
  label: string;
  value: string;
  /** Secret values get a "hidden until shown" treatment. */
  secret: boolean;
}

export interface IntegrationActionState {
  /** "warning": the main step succeeded but a follow-up step did not (said explicitly). */
  status: "idle" | "success" | "warning" | "error";
  message?: string;
  fieldErrors?: Record<string, string>;
  oneTime?: { title: string; values: OneTimeValue[]; note: string };
}

type Outcome = Omit<IntegrationActionState, "status"> & { status?: "success" | "warning" };

async function authorize(slug: string): Promise<OrgAccess | IntegrationActionState> {
  const result = await checkOrgPermission(slug, "integrations:manage");
  switch (result.status) {
    case "ok":
      return { user: result.user, org: result.org, role: result.role };
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(`/org/${slug}/settings/integrations`)}`);
    case "not-found":
      return { status: "error", message: "Organization not found." };
    case "suspended":
      return { status: "error", message: "This organization is suspended." };
    case "forbidden":
      return { status: "error", message: "Only owners and admins can manage integrations." };
  }
}

const isAccess = (v: OrgAccess | IntegrationActionState): v is OrgAccess => "org" in v;

async function run(
  slug: string,
  action: string,
  operation: (access: OrgAccess) => Promise<Outcome>,
): Promise<IntegrationActionState> {
  const access = await authorize(slug);
  if (!isAccess(access)) return access;
  try {
    const outcome = await operation(access);
    refresh();
    return { ...outcome, status: outcome.status ?? "success" };
  } catch (error) {
    if (error instanceof AppError) {
      // Things may have changed (e.g. a reservation recorded): show the current state.
      refresh();
      return { status: "error", message: error.message, fieldErrors: error.fieldErrors };
    }
    // Never log the error's message text here (it is logged with the redacting serializer).
    (await requestLogger({ action, slug })).error({ err: error }, "Integration action failed");
    return { status: "error", message: "Something went wrong. Please try again." };
  }
}

const text = (formData: FormData, name: string) => {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
};

function integrationInput(formData: FormData) {
  return {
    name: text(formData, "name"),
    scopes: formData.getAll("scopes").filter((v) => typeof v === "string"),
    eventTypes: formData.getAll("eventTypes").filter((v) => typeof v === "string"),
  };
}

function cleanupMessage(done: string, cleanup: CleanupSummary): Outcome {
  if (cleanup.status === "done" && cleanup.failed === 0) {
    return { message: `${done} It was also removed from the credential service.` };
  }
  return {
    status: "warning",
    message:
      `${done} Removing it from the credential service is not finished yet; it will be ` +
      "retried automatically (see Clean-up below). It can no longer be used either way.",
  };
}

function syncMessage(saved: string, sync: CognitoSyncResult): Outcome {
  switch (sync.status) {
    case "done":
    case "not_needed":
      return { message: saved };
    case "not_configured":
      return {
        status: "warning",
        message: `${saved} The API credentials could not be updated because the credential service is not configured. Removed scopes are refused anyway.`,
      };
    case "failed":
      return {
        status: "warning",
        message: `${saved} ${sync.failed} of ${sync.total} API credentials could not be updated in the credential service. Removed scopes are refused anyway; use "Retry sync" to finish.`,
      };
  }
}

// --------------------------------------------------------------------------- actions

/** Create an integration, then open it. */
export async function createIntegrationAction(
  slug: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  let createdId: string | undefined;
  const state = await run(slug, "createIntegration", async (access) => {
    createdId = (await createIntegration(access, integrationInput(formData))).id;
    return { message: "Integration created." };
  });
  if (state.status === "success" && createdId) {
    redirect(`/org/${slug}/settings/integrations/${createdId}`);
  }
  return state;
}

export async function updateIntegrationAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "updateIntegration", async (access) => {
    const { sync } = await updateIntegration(access, integrationId, integrationInput(formData));
    return syncMessage("Changes saved.", sync);
  });
}

export async function syncApiClientsAction(
  slug: string,
  integrationId: string,
): Promise<IntegrationActionState> {
  return run(slug, "syncApiClients", async (access) =>
    syncMessage("Sync finished.", await syncApiClients(access, integrationId)),
  );
}

export async function setIntegrationStatusAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "setIntegrationStatus", async (access) => {
    if (text(formData, "intent") === "enable") {
      await enableIntegration(access, integrationId);
      return { message: "Integration enabled." };
    }
    await disableIntegration(access, integrationId);
    return {
      message: "Integration disabled. Its webhooks and API calls are refused until it is enabled.",
    };
  });
}

export async function reassignIntegrationAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "reassignIntegration", async (access) => {
    await reassignIntegration(access, integrationId, text(formData, "actingUserId"));
    return { message: "Acting member changed." };
  });
}

export async function archiveIntegrationAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "archiveIntegration", async (access) => {
    if (text(formData, "confirm") !== "archive") {
      throw new ValidationError("Type archive to confirm.", {
        fieldErrors: { confirm: "Type archive to confirm." },
      });
    }
    const cleanup = await archiveIntegration(access, integrationId);
    const done = "Integration archived. All its credentials and signing secrets are revoked.";
    if (cleanup.status === "nothing_due" || (cleanup.status === "done" && cleanup.failed === 0)) {
      return {
        message:
          cleanup.deleted > 0
            ? `${done} Its API credentials were removed from the credential service.`
            : done,
      };
    }
    return cleanupMessage(done, cleanup);
  });
}

export async function issueApiCredentialAction(
  slug: string,
  integrationId: string,
): Promise<IntegrationActionState> {
  return run(slug, "issueApiCredential", async (access) => {
    const issued = await issueApiCredential(access, integrationId);
    return {
      message: "API credential issued.",
      oneTime: {
        title: "New API credential",
        values: [
          { label: "Client ID", value: issued.clientId, secret: false },
          { label: "Client secret", value: issued.clientSecret, secret: true },
        ],
        note: "Copy the client secret now and store it safely. It is shown only once and cannot be retrieved later.",
      },
    };
  });
}

export async function rotateApiSecretAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "rotateApiSecret", async (access) => {
    const clientId = text(formData, "clientId");
    const added = await rotateApiCredentialSecret(access, integrationId, clientId);
    return {
      message: "A second client secret was added. Both secrets work until you finish the rotation.",
      oneTime: {
        title: "New client secret",
        values: [
          { label: "Client ID", value: clientId, secret: false },
          { label: "New client secret", value: added.clientSecret, secret: true },
        ],
        note: "Copy the new secret now. It is shown only once. When the integration uses it, finish the rotation to delete the old secret.",
      },
    };
  });
}

export async function finishRotationAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "finishRotation", async (access) => {
    await finishApiCredentialRotation(
      access,
      integrationId,
      text(formData, "clientId"),
      text(formData, "secretId"),
    );
    return {
      message:
        "Old secret deleted. It can no longer get new tokens; tokens it already got stay valid for up to 15 minutes.",
    };
  });
}

export async function revokeApiCredentialAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "revokeApiCredential", async (access) => {
    const result = await revokeApiCredential(access, integrationId, text(formData, "clientId"));
    return cleanupMessage(
      "API credential revoked: CredentialTrack refuses it from now on.",
      result.cleanup,
    );
  });
}

export async function issueSigningSecretAction(
  slug: string,
  integrationId: string,
): Promise<IntegrationActionState> {
  return run(slug, "issueSigningSecret", async (access) => {
    const issued = await issueSigningSecret(access, integrationId);
    return {
      message: `Signing secret version ${issued.version} created.`,
      oneTime: {
        title: `Webhook signing secret (version ${issued.version})`,
        values: [{ label: "Signing secret", value: issued.secret, secret: true }],
        note: "Copy the signing secret now and store it in the sending system. It is shown only once and cannot be retrieved later. A previous secret keeps working for 7 days.",
      },
    };
  });
}

export async function revokeSigningSecretAction(
  slug: string,
  integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "revokeSigningSecret", async (access) => {
    await revokeSigningSecret(access, integrationId, text(formData, "secretId"));
    return { message: "Signing secret revoked. Webhooks signed with it are refused from now on." };
  });
}

export async function retryCleanupAction(
  slug: string,
  _integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "retryCleanup", async (access) => {
    const cleanup = await retryCleanupTask(access, text(formData, "taskId"));
    if (cleanup.status === "done" && cleanup.failed === 0) return { message: "Clean-up finished." };
    return {
      status: "warning",
      message: "Clean-up was restarted but is not finished yet. It will be retried automatically.",
    };
  });
}

export async function retrySecretOperationAction(
  slug: string,
  _integrationId: string,
  _previous: IntegrationActionState,
  formData: FormData,
): Promise<IntegrationActionState> {
  return run(slug, "retrySecretOperation", async (access) => {
    const cleanup = await retrySecretOperation(access, text(formData, "operationId"));
    if (cleanup.status === "done" && cleanup.failed === 0) {
      return { message: "The secret change was completed." };
    }
    return {
      status: "warning",
      message:
        "The secret change was restarted but is not finished yet. It will be retried automatically.",
    };
  });
}

/**
 * Puts a failed event back in the queue (Stage 13.6 Gate 4). The event id and the replay number
 * the page showed come from the browser and are checked again by the service and PostgreSQL.
 */
export async function replayEventAction(
  slug: string,
  eventId: string,
  shownReplayNo: number,
): Promise<IntegrationActionState> {
  return run(slug, "replayEvent", async (access) => {
    await replayEvent(access, { eventId, shownReplayNo });
    return { message: "The event was put back in the queue." };
  });
}
