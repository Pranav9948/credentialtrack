import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import {
  getCertificateRegister,
  hasRegisterFilters,
  parseRegisterQuery,
} from "@/server/training/certificate-register";
import { listPrograms } from "@/server/training/programs";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { ServiceUnavailable, isServiceUnavailable } from "../_training/certificate-ui";
import { OrgPageSkeleton } from "../_training/org-skeleton";
import { CertificatesView } from "./certificates-view";

export const metadata = { title: "Certificates" };

/**
 * The staff certificate register (Stage 11.10; Stage 11.8's expiry lists are now its status
 * filters): owner, admin, coordinator (certificates:issue). Filters, sorting and paging happen
 * in PostgreSQL (app.certificate_register), which checks the role and the organization again
 * and computes every state and day count with its own clock. Verification codes are never
 * shown. The filters are a plain GET form, so every view has its own shareable address.
 */
export default function CertificatesPage({
  params,
  searchParams,
}: PageProps<"/org/[slug]/certificates">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading certificates…" />}>
        <Certificates params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Certificates({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.certificateRegister,
    `/org/${slug}/certificates`,
  );
  const { query, invalid } = parseRegisterQuery(await searchParams);
  const s = access.org.slug;
  let loaded;
  try {
    loaded = await Promise.all([
      getCertificateRegister(access, query, { summary: true }),
      listPrograms(access, "all"),
    ]);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    return (
      <div className="flex flex-col gap-8">
        <OrgNav slug={s} name={access.org.name} role={access.role} current="certificates" />
        <ServiceUnavailable />
      </div>
    );
  }
  const [d, programs] = loaded;

  return (
    <CertificatesView
      slug={s}
      name={access.org.name}
      role={access.role}
      query={query}
      invalidMessages={Object.values(invalid)}
      filtered={hasRegisterFilters(query)}
      data={d}
      summary={d.summary!}
      programs={programs}
    />
  );
}
