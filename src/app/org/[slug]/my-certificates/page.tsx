import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { listMyOrgCertificates } from "@/server/training/certificate-register";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { displayState, remainingText } from "../_training/certificate-format";
import { ServiceUnavailable, StateBadge, isServiceUnavailable } from "../_training/certificate-ui";
import { Section, formatDate, listClass } from "../_training/ui";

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
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-10 sm:px-6">
      <Suspense fallback={<p className="text-zinc-500">Loading your certificates…</p>}>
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
  const s = access.org.slug;
  let certificates;
  try {
    certificates = await listMyOrgCertificates(access);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    return (
      <div className="flex flex-col gap-8">
        <OrgNav slug={s} name={access.org.name} role={access.role} current="my-certificates" />
        <ServiceUnavailable what="Your certificates" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="my-certificates" />

      <div>
        <h2 className="text-xl font-semibold">My certificates</h2>
        <p className="text-sm text-zinc-500">
          Certificates issued to you by {access.org.name}. Anyone can check a certificate with the
          verification link printed on the PDF.
        </p>
      </div>

      <Section title={`Certificates (${certificates.length})`}>
        {certificates.length === 0 ? (
          <p className="text-sm text-zinc-500">
            You have no certificates yet. When you meet all the requirements of a program, your
            coordinator can issue one; it will appear here.
          </p>
        ) : (
          <ul className={listClass}>
            {certificates.map((c) => {
              const remaining = remainingText(c);
              const download = c.canDownload
                ? `/org/${encodeURIComponent(s)}/certificates/${encodeURIComponent(c.id)}/download`
                : null;
              return (
                <li key={c.number} className="flex flex-col gap-1 p-3 text-sm">
                  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                    <span className="min-w-0">
                      <span className="font-medium break-words">{c.title}</span>
                      <span className="block break-words text-zinc-600 dark:text-zinc-400">
                        {c.programName} · {access.org.name}
                      </span>
                    </span>
                    <StateBadge state={displayState(c)} />
                  </div>
                  <span className="font-mono text-xs break-all text-zinc-600 dark:text-zinc-400">
                    {c.number}
                  </span>
                  <span className="text-xs text-zinc-500">
                    Issued {formatDate(c.issuedAt)}
                    {remaining ? ` · ${remaining}` : ""}
                    {c.state === "revoked" && c.expiresAt
                      ? ` · Expiry date ${formatDate(c.expiresAt)}`
                      : ""}
                  </span>
                  {c.state === "revoked" && (
                    <p className="text-xs text-red-700 dark:text-red-300">
                      This certificate was revoked
                      {c.revokedAt ? ` on ${formatDate(c.revokedAt)}` : ""} and is no longer valid.
                      Please contact your coordinator if you have questions.
                    </p>
                  )}
                  {download ? (
                    // Plain <a>: the route handler redirects to a short-lived file link.
                    <a
                      href={download}
                      className="text-xs font-medium text-blue-700 underline hover:text-blue-900 dark:text-blue-300 dark:hover:text-blue-100"
                    >
                      Download PDF<span className="sr-only"> of certificate {c.number}</span>
                    </a>
                  ) : (
                    <span className="text-xs text-zinc-500">PDF download is not available.</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}
