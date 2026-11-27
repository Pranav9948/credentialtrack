"use server";

import { z } from "zod";
import { updateUserName } from "@/server/auth/cognito-user";
import { requireSession, saveSession } from "@/server/auth/current-user";
import { errorName } from "@/server/auth/refresh";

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

/** Server Action: update the signed-in user's full name in Cognito and in the session. */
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
    console.error("Profile update failed:", errorName(error));
    return { status: "error", message: "Could not update your name. Please try again." };
  }

  await saveSession({ ...session, user: { ...session.user, name } });
  return { status: "success", message: "Your name has been updated." };
}
