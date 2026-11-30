"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { checkOrgPermission } from "@/server/authz/org-access";
import { AppError } from "@/server/errors";
import { requestLogger } from "@/server/log/request";
import { orgSettingsSchema, updateOrgSettings } from "@/server/orgs/settings";

export interface SettingsActionState {
  status: "idle" | "success" | "error";
  message?: string;
  fieldErrors?: Record<string, string>;
}

/** Save organization settings. Re-checks org:update on the server (owner/admin only). */
export async function saveSettingsAction(
  slug: string,
  _previous: SettingsActionState,
  formData: FormData,
): Promise<SettingsActionState> {
  const access = await checkOrgPermission(slug, "org:update");
  switch (access.status) {
    case "ok":
      break;
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(`/org/${slug}/settings`)}`);
    case "not-found":
      return { status: "error", message: "Organization not found." };
    case "suspended":
      return { status: "error", message: "This organization is suspended." };
    case "forbidden":
      return { status: "error", message: "Only owners and admins can change settings." };
  }

  const parsed = orgSettingsSchema.safeParse({
    name: formData.get("name"),
    contactEmail: formData.get("contactEmail"),
    contactPhone: formData.get("contactPhone"),
  });
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "_");
      fieldErrors[key] ??= issue.message;
    }
    return { status: "error", message: "Please check the highlighted fields.", fieldErrors };
  }

  try {
    const { changed } = await updateOrgSettings(access, parsed.data);
    refresh();
    return { status: "success", message: changed.length ? "Settings saved." : "No changes." };
  } catch (error) {
    if (error instanceof AppError) return { status: "error", message: error.message };
    (await requestLogger({ action: "saveSettings" })).error({ err: error }, "Save settings failed");
    return { status: "error", message: "Something went wrong. Please try again." };
  }
}
