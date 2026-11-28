import { redirect } from "next/navigation";
import { Suspense } from "react";

/** /org/<slug> -> /org/<slug>/dashboard (access is checked there). */
export default function OrgIndexPage({ params }: PageProps<"/org/[slug]">) {
  return (
    <Suspense fallback={null}>
      <RedirectToDashboard params={params} />
    </Suspense>
  );
}

async function RedirectToDashboard({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<null> {
  const { slug } = await params;
  redirect(`/org/${encodeURIComponent(slug)}/dashboard`);
}
