"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import {
  approveForAssistant,
  rejectForAssistant,
  setAssistantEnabled,
  withdrawFromAssistant,
} from "@/server/assistant/review";
import { checkOrgPermission, type OrgAccess } from "@/server/authz/org-access";
import type { Permission } from "@/server/authz/permissions";
import { AppError } from "@/server/errors";
import { requestLogger } from "@/server/log/request";
import type { TrainingFormState } from "../_training/actions";

/**
 * Staff actions for the AI assistant (Stage 14.4). Each one checks the permission on the server,
 * whatever the page showed; PostgreSQL checks the role and the organization again.
 * assistant:review = owner, admin, coordinator. assistant:switch = owner, admin.
 */
const FORBIDDEN = {
  "assistant:review":
    "Only owners, admins and coordinators can review materials for the assistant.",
  "assistant:switch": "Only owners and admins can turn the assistant on or off.",
} as const satisfies Partial<Record<Permission, string>>;

async function run(
  slug: string,
  action: string,
  permission: keyof typeof FORBIDDEN,
  operation: (access: OrgAccess) => Promise<string>,
): Promise<TrainingFormState> {
  const access = await checkOrgPermission(slug, permission);
  switch (access.status) {
    case "ok":
      break;
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(`/org/${slug}/assistant-materials`)}`);
    case "not-found":
      return { status: "error", message: "Organization not found." };
    case "suspended":
      return { status: "error", message: "This organization is suspended." };
    case "forbidden":
      return { status: "error", message: FORBIDDEN[permission] };
  }
  try {
    const message = await operation(access);
    refresh();
    return { status: "success", message };
  } catch (error) {
    if (error instanceof AppError) {
      // No refresh here: the row (for example of a material archived in the meantime) would
      // disappear together with the message that explains why nothing happened. The next
      // visit shows the current state.
      return { status: "error", message: error.message };
    }
    (await requestLogger({ action, slug })).error({ err: error }, "Assistant action failed");
    return { status: "error", message: "Something went wrong. Please try again." };
  }
}

export async function approveMaterialAction(
  slug: string,
  materialId: string,
  _prev: TrainingFormState,
  formData: FormData,
): Promise<TrainingFormState> {
  return run(slug, "assistant.approve", "assistant:review", async (access) => {
    const confirmed = formData.get("confirmed") === "yes";
    const state = await approveForAssistant(access, materialId, confirmed);
    return state === "ready"
      ? "This material is already approved and ready."
      : "Approved. The file will be read before the assistant can use it.";
  });
}

export async function rejectMaterialAction(
  slug: string,
  materialId: string,
): Promise<TrainingFormState> {
  return run(slug, "assistant.reject", "assistant:review", async (access) =>
    (await rejectForAssistant(access, materialId)) === "withdrawn"
      ? "Rejected. A colleague had approved this material; the approval was withdrawn."
      : "Rejected and recorded in the audit log. The assistant does not use this material.",
  );
}

export async function withdrawMaterialAction(
  slug: string,
  materialId: string,
): Promise<TrainingFormState> {
  return run(slug, "assistant.withdraw", "assistant:review", async (access) =>
    (await withdrawFromAssistant(access, materialId))
      ? "Approval withdrawn. The text read from the file was deleted."
      : "This material was not approved any more. Nothing was changed.",
  );
}

export async function setAssistantEnabledAction(
  slug: string,
  enabled: boolean,
): Promise<TrainingFormState> {
  return run(slug, "assistant.switch", "assistant:switch", async (access) => {
    // Arguments of an action come from the browser: only exactly `true` turns it on.
    const on = enabled === true;
    await setAssistantEnabled(access, on);
    return on ? "The assistant is on." : "The assistant is off.";
  });
}
