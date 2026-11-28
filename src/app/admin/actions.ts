"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  AdminActionError,
  createOrganizationForProvider,
  providerOrgSchema,
  setOrganizationStatus,
} from "@/server/admin/organizations";
import { requestLogger } from "@/server/log/request";
import { checkPlatformAdmin, type PlatformAdmin } from "@/server/authz/platform-admin";
import { SlugTakenError } from "@/server/orgs/organizations";

export interface AdminActionState {
  status: "idle" | "success" | "error";
  message?: string;
}

/** Every admin action re-checks the database flag. Non-admins learn nothing. */
async function authorize(): Promise<PlatformAdmin | AdminActionState> {
  const result = await checkPlatformAdmin();
  switch (result.status) {
    case "ok":
      return { user: result.user };
    case "unauthenticated":
    case "stale-session":
      redirect("/auth/login?returnTo=%2Fadmin");
    case "not-admin":
      return { status: "error", message: "Not found." };
  }
}

const isAdmin = (v: PlatformAdmin | AdminActionState): v is PlatformAdmin => "user" in v;

async function failure(error: unknown, what: string): Promise<AdminActionState> {
  if (error instanceof AdminActionError) return { status: "error", message: error.message };
  if (error instanceof SlugTakenError) {
    return { status: "error", message: "That URL is already taken. Please choose another." };
  }
  if (error instanceof z.ZodError) return { status: "error", message: "Invalid request." };
  (await requestLogger({ action: "admin", operation: what })).error(
    { err: error },
    "Admin action failed",
  );
  return { status: "error", message: "Something went wrong. Please try again." };
}

export async function createProviderOrgAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const admin = await authorize();
  if (!isAdmin(admin)) return admin;

  const parsed = providerOrgSchema.safeParse({
    name: formData.get("name"),
    slug: formData.get("slug"),
    ownerEmail: formData.get("ownerEmail"),
  });
  if (!parsed.success) return { status: "error", message: parsed.error.issues[0]?.message };

  try {
    await createOrganizationForProvider(admin, parsed.data);
  } catch (error) {
    return await failure(error, "organization creation");
  }
  refresh();
  return {
    status: "success",
    message: `Created ${parsed.data.name}. ${parsed.data.ownerEmail} can accept the owner invitation after signing in with that verified email.`,
  };
}

export async function setOrgStatusAction(
  organizationId: string,
  status: "active" | "suspended",
): Promise<AdminActionState> {
  const admin = await authorize();
  if (!isAdmin(admin)) return admin;
  try {
    await setOrganizationStatus(
      admin,
      organizationId,
      z.enum(["active", "suspended"]).parse(status),
    );
  } catch (error) {
    return await failure(error, "status change");
  }
  refresh();
  return { status: "success", message: status === "suspended" ? "Suspended." : "Reactivated." };
}
