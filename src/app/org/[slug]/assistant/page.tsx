import { Suspense } from "react";
import { getAssistantStatus } from "@/server/assistant/ask";
import { requireOrgPermission } from "@/server/authz/org-access";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { AssistantView } from "./assistant-view";

export const metadata = { title: "Ask the assistant" };

type Props = PageProps<"/org/[slug]/assistant">;

/**
 * Stage 14.6: the AI assistant for every active member. Learners get answers only from approved
 * material of their own enrolments; staff from all approved material of the organization (the
 * database decides). Off by default: then the page says so and offers no form.
 */
export default function AssistantPage({ params }: Props) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading the assistant…" />}>
        <Assistant params={params} />
      </Suspense>
    </main>
  );
}

async function Assistant({ params }: Pick<Props, "params">) {
  const { slug } = await params;
  const access = await requireOrgPermission(slug, "org:view", `/org/${slug}/assistant`);
  const status = await getAssistantStatus(access);
  return (
    <AssistantView
      slug={access.org.slug}
      name={access.org.name}
      role={access.role}
      status={{ ...status, resetsAt: status.resetsAt.toISOString() }}
    />
  );
}
