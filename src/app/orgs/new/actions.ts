"use server";

import { redirect } from "next/navigation";
import { requireUserSession } from "@/server/auth/current-user";
import { requestLogger } from "@/server/log/request";
import {
  SlugTakenError,
  createOrganization,
  organizationInputSchema,
} from "@/server/orgs/organizations";

export interface CreateOrgState {
  status: "idle" | "error";
  message?: string;
  fieldErrors?: { name?: string; slug?: string };
  values?: { name: string; slug: string };
}

/**
 * Server Action: create an organization; the signed-in user becomes its owner.
 * Only `name` and `slug` are read from the form - the owner is always the session user.
 */
export async function createOrganizationAction(
  _previous: CreateOrgState,
  formData: FormData,
): Promise<CreateOrgState> {
  const session = await requireUserSession("/orgs/new");

  const raw = { name: formData.get("name"), slug: formData.get("slug") };
  const values = {
    name: typeof raw.name === "string" ? raw.name : "",
    slug: typeof raw.slug === "string" ? raw.slug : "",
  };

  const parsed = organizationInputSchema.safeParse(raw);
  if (!parsed.success) {
    const fieldErrors: CreateOrgState["fieldErrors"] = {};
    for (const issue of parsed.error.issues) {
      const field = issue.path[0];
      if ((field === "name" || field === "slug") && !fieldErrors[field]) {
        fieldErrors[field] = issue.message;
      }
    }
    return { status: "error", fieldErrors, values };
  }

  let slug: string;
  try {
    ({ slug } = await createOrganization(session.user.dbUserId, parsed.data));
  } catch (error) {
    if (error instanceof SlugTakenError) {
      return {
        status: "error",
        fieldErrors: { slug: "That URL is already taken. Please choose another." },
        values,
      };
    }
    (await requestLogger({ action: "createOrganization" })).error(
      { err: error },
      "Organization creation failed",
    );
    return {
      status: "error",
      message: "Could not create the organization. Please try again.",
      values,
    };
  }

  // Outside try/catch: redirect() works by throwing.
  redirect(`/org/${slug}/dashboard`);
}
