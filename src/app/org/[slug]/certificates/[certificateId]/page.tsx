import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getCertificateDetail } from "@/server/training/certificate-register";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { revokeCertificateAction } from "../../_training/actions";
import {
  certificateDownloadHref,
  displayState,
  historyLabel,
  remainingText,
} from "../../_training/certificate-format";
import {
  RevocationDetails,
  RevokeCertificateForm,
  ServiceUnavailable,
  StateBadge,
  isServiceUnavailable,
} from "../../_training/certificate-ui";
import { Section, formatDate, listClass } from "../../_training/ui";

export const metadata = { title: "Certificate" };

/**
 * One certificate for staff (Stage 11.10): owner, admin, coordinator (certificates:issue).
 * Details (never the verification code), the revocation (with the private reason), the revoke
 * form while it is not revoked, the PDF download and the history (certificate.* audit events:
 * action, time and who - never their details). An unknown id, a malformed id and another
 * organization's certificate all show the same "not found" page.
 */
export default function CertificatePage({
  params,
}: PageProps<"/org/[slug]/certificates/[certificateId]">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-10 sm:px-6">
      <Suspense fallback={<p className="text-zinc-500">Loading certificate…</p>}>
        <Certificate params={params} />
      </Suspense>
    </main>
  );
}

const timeFormat = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

async function Certificate({
  params,
}: {
  params: Promise<{ slug: string; certificateId: string }>;
}) {
  const { slug, certificateId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.certificateDetail,
    `/org/${slug}/certificates/${certificateId}`,
  );
  const s = access.org.slug;
  let c;
  try {
    c = await getCertificateDetail(access, certificateId);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    return (
      <div className="flex flex-col gap-8">
        <OrgNav slug={s} name={access.org.name} role={access.role} current="certificates" />
        <ServiceUnavailable />
      </div>
    );
  }
  if (!c) notFound();
  const download = certificateDownloadHref(s, c, "manager");
  const remaining = remainingText(c);
  const rows: [string, string][] = [
    ["Holder", c.holderName || "(no name)"],
    ["Program", c.programName],
    ["Certificate number", c.number],
    ["Issued", formatDate(c.issuedAt)],
    [
      c.state === "revoked" ? "Expiry date" : "Expiry",
      c.state === "revoked" ? (c.expiresAt ? formatDate(c.expiresAt) : "Never expires") : remaining,
    ],
    ["Requirements met at issue", String(c.requirementCount)],
    [
      "PDF",
      c.documentCreatedAt ? `Generated ${formatDate(c.documentCreatedAt)}` : "Not generated yet",
    ],
  ];

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="certificates" />

      <div>
        <Link
          href={`/org/${encodeURIComponent(s)}/certificates`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← Certificate register
        </Link>
        <h2 className="mt-1 flex flex-wrap items-center gap-2 text-xl font-semibold">
          <span className="break-words">{c.title}</span> <StateBadge state={displayState(c)} />
        </h2>
        <p className="font-mono text-sm break-all text-zinc-600 dark:text-zinc-400">{c.number}</p>
      </div>

      <Section title="Details">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="font-medium text-zinc-600 dark:text-zinc-400">{label}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {download && (
            // Plain <a>: the route handler redirects to a short-lived file link.
            <a href={download} className="underline">
              Download PDF
            </a>
          )}
          <Link
            href={`/org/${encodeURIComponent(s)}/enrollments/${encodeURIComponent(c.enrollmentId)}/progress`}
            className="underline"
          >
            Learner progress
          </Link>
        </p>
      </Section>

      <Section title="Revocation">
        <div id="revoke" className="scroll-mt-6">
          {c.revocation ? (
            <RevocationDetails revocation={c.revocation} />
          ) : (
            <>
              <p className="text-sm text-zinc-500">This certificate has not been revoked.</p>
              <RevokeCertificateForm
                certificate={c}
                action={revokeCertificateAction.bind(null, s, c.id)}
              />
            </>
          )}
        </div>
      </Section>

      <Section title="History">
        {c.history.length === 0 ? (
          <p className="text-sm text-zinc-500">No events have been recorded yet.</p>
        ) : (
          <ol className={listClass}>
            {c.history.map((h, i) => (
              <li
                key={`${h.at.toISOString()}-${i}`}
                className="flex flex-wrap justify-between gap-x-4 gap-y-1 p-3 text-sm"
              >
                <span className="font-medium">{historyLabel(h.action)}</span>
                <span className="text-xs text-zinc-500">
                  {timeFormat.format(h.at)} UTC · {h.actorName ?? "System"}
                </span>
              </li>
            ))}
          </ol>
        )}
        <p className="text-xs text-zinc-500">
          The latest 200 events. Reasons and other details are not shown here.
        </p>
      </Section>
    </div>
  );
}
