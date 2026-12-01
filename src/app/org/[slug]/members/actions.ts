"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { checkOrgPermission, type OrgAccess } from "@/server/authz/org-access";
import { requestLogger } from "@/server/log/request";
import { requestProgressRefresh } from "@/server/realtime/publisher";
import {
  MemberActionError,
  changeMemberRole,
  inviteSchema,
  inviteMember,
  removeMember,
  revokeInvitation,
  roleSchema,
} from "@/server/orgs/members";

export interface MemberActionState {
  status: "idle" | "success" | "error";
  message?: string;
}

/**
 * Every action re-checks "members:manage" on the server (the UI hiding buttons is only a
 * convenience). Non-throwing check, so refusals become friendly messages.
 */
async function authorize(slug: string): Promise<OrgAccess | MemberActionState> {
  const result = await checkOrgPermission(slug, "members:manage");
  switch (result.status) {
    case "ok":
      return { user: result.user, org: result.org, role: result.role };
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(`/org/${slug}/members`)}`);
    case "not-found":
      return { status: "error", message: "Organization not found." };
    case "suspended":
      return { status: "error", message: "This organization is suspended." };
    case "forbidden":
      return { status: "error", message: "You do not have permission to manage members." };
  }
}

const isAccess = (v: OrgAccess | MemberActionState): v is OrgAccess => "org" in v;

async function run(
  slug: string,
  operation: (access: OrgAccess) => Promise<string>,
): Promise<MemberActionState> {
  const access = await authorize(slug);
  if (!isAccess(access)) return access;
  try {
    const message = await operation(access);
    refresh(); // show the updated member list
    // Removing a member / changing a role can withdraw enrollments inside the database:
    // best-effort live-progress catch-up after the commit (never throws/blocks).
    requestProgressRefresh(access);
    return { status: "success", message };
  } catch (error) {
    if (error instanceof MemberActionError) return { status: "error", message: error.message };
    if (error instanceof z.ZodError) {
      return { status: "error", message: "Invalid request." };
    }
    (await requestLogger({ action: "members", slug })).error(
      { err: error },
      "Member action failed",
    );
    return { status: "error", message: "Something went wrong. Please try again." };
  }
}

export async function inviteMemberAction(
  slug: string,
  _previous: MemberActionState,
  formData: FormData,
): Promise<MemberActionState> {
  const parsed = inviteSchema.safeParse({
    email: formData.get("email"),
    role: formData.get("role"),
  });
  if (!parsed.success) return { status: "error", message: parsed.error.issues[0]?.message };
  return run(slug, async (access) => {
    await inviteMember(access, parsed.data);
    return `Invitation saved for ${parsed.data.email}. They can accept it after signing in with that verified email.`;
  });
}

export async function revokeInvitationAction(
  slug: string,
  invitationId: string,
): Promise<MemberActionState> {
  return run(slug, async (access) => {
    await revokeInvitation(access, invitationId);
    return "Invitation revoked.";
  });
}

export async function changeRoleAction(
  slug: string,
  membershipId: string,
  _previous: MemberActionState,
  formData: FormData,
): Promise<MemberActionState> {
  const role = roleSchema.safeParse(formData.get("role"));
  if (!role.success) return { status: "error", message: role.error.issues[0]?.message };
  return run(slug, async (access) => {
    await changeMemberRole(access, membershipId, role.data);
    return "Role updated.";
  });
}

export async function removeMemberAction(
  slug: string,
  membershipId: string,
): Promise<MemberActionState> {
  return run(slug, async (access) => {
    await removeMember(access, membershipId);
    return "Member removed.";
  });
}
