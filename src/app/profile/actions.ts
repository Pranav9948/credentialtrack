"use server";

import { z } from "zod";
import { updateUserName } from "@/server/auth/cognito-user";
import { requireSession, saveSession } from "@/server/auth/current-user";
import { requestLogger } from "@/server/log/request";
import { updateUserNameInDb } from "@/server/users/sync";

export interface ProfileFormState {
  status: "idle" | "success" | "error";
  message?: string;
}

const nameSchema = z
  .string({ message: "Please enter your name." })
  .trim()
  .min(1, { message: "Please enter your name." })
  .max(100, { message: "Name must be 100 characters or fewer." })
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
    message: "Name contains invalid characters.",
  });

/** Server Action: update the signed-in user's full name in Cognito, our database and the session. */
export async function updateNameAction(
  _previous: ProfileFormState,
  formData: FormData,
): Promise<ProfileFormState> {
  // Never trust the page: check the session again inside the action.
  const session = await requireSession("/profile");

  const parsed = nameSchema.safeParse(formData.get("name"));
  if (!parsed.success) return { status: "error", message: parsed.error.issues[0]?.message };

  const name = parsed.data;
  if (name === session.user.name) return { status: "success", message: "No changes to save." };

  try {
    await updateUserName(session.accessToken, name);
  } catch (error) {
    (await requestLogger({ action: "updateName" })).error({ err: error }, "Profile update failed");
    return { status: "error", message: "Could not update your name. Please try again." };
  }

  // Keep our database copy in step. Cognito is the source of truth: if this fails,
  // the next sign-in re-syncs the name, so the user still sees success.
  try {
    await updateUserNameInDb(session.user.sub, name);
  } catch (error) {
    (await requestLogger({ action: "updateName" })).warn(
      { err: error },
      "Profile name DB sync failed (will re-sync at next sign-in)",
    );
  }

  await saveSession({ ...session, user: { ...session.user, name } });
  return { status: "success", message: "Your name has been updated." };
}
