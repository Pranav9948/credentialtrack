import { Suspense } from "react";
import { requireOrgPermission } from "@/server/authz/org-access";
import { listMyOrgCertificates, type MyCertificate } from "@/server/training/certificate-register";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { isServiceUnavailable } from "../_training/certificate-ui";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { MyCertificatesView } from "./my-certificates-view";

export const metadata = { title: "My certificates" };

/**
 * A learner's own certificates in this organization (Stage 11.10; records:view-own). The
 * database selects them by the signed-in user (app.my_certificates) - there is nothing in the
 * address to change, so no other learner's certificate can be requested. Shown: title, number,
 * organization, program, dates, state and days remaining, and a download link when the
 * database allows it now (not for revoked certificates). Never ids, storage keys or
 * verification codes as text.
 */
export default function MyCertificatesPage({ params }: PageProps<"/org/[slug]/my-certificates">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton cards label="Loading your certificates…" />}>
        <MyCertificates params={params} />
      </Suspense>
    </main>
  );
}

async function MyCertificates({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myCertificates,
    `/org/${slug}/my-certificates`,
  );
  let certificates: MyCertificate[] | null;
  try {
    certificates = await listMyOrgCertificates(access);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    certificates = null;
  }

  return (
    <MyCertificatesView
      slug={access.org.slug}
      orgName={access.org.name}
      role={access.role}
      certificates={certificates}
    />
  );
}
