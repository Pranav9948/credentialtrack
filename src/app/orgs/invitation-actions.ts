"use server";

import { redirect } from "next/navigation";
import { requireUserSession } from "@/server/auth/current-user";
import { errorName } from "@/server/auth/refresh";
import { MemberActionError, acceptInvitation } from "@/server/orgs/members";

export interface AcceptState {
  status: "idle" | "error";
  message?: string;
}

/**
 * Accept an invitation as the signed-in user. The user id comes from the session; the
 * invitation must match their verified email (checked in code and by RLS).
 */
export async function acceptInvitationAction(invitationId: string): Promise<AcceptState> {
  const session = await requireUserSession("/orgs");

  let orgSlug: string;
  try {
    ({ orgSlug } = await acceptInvitation(session.user.dbUserId, invitationId));
  } catch (error) {
    if (error instanceof MemberActionError) return { status: "error", message: error.message };
    console.error("Accepting invitation failed:", errorName(error));
    return { status: "error", message: "Could not accept the invitation. Please try again." };
  }
  redirect(`/org/${orgSlug}/dashboard`);
}
