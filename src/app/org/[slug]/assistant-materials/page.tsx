import { Suspense } from "react";
import { getReviewPage, parseReviewQuery } from "@/server/assistant/review";
import { requireOrgPermission } from "@/server/authz/org-access";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { ReviewView } from "./review-view";

export const metadata = { title: "AI assistant" };

type Props = PageProps<"/org/[slug]/assistant-materials">;

export default function AssistantMaterialsPage({ params, searchParams }: Props) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading the AI assistant…" />}>
        <Review params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Review({ params, searchParams }: Pick<Props, "params" | "searchParams">) {
  const { slug } = await params;
  // Owners, admins and coordinators; everyone else gets the access-denied page.
  const access = await requireOrgPermission(
    slug,
    "assistant:review",
    `/org/${slug}/assistant-materials`,
  );
  const data = await getReviewPage(access, parseReviewQuery(await searchParams));
  return (
    <ReviewView slug={access.org.slug} name={access.org.name} role={access.role} data={data} />
  );
}
