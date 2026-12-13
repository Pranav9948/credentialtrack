import Link from "next/link";
import type { ReactNode } from "react";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { MyCertificate } from "@/server/training/certificate-register";
import { EmptyState } from "../_training/detail-ui";
import {
  DISPLAY_STATE_LABELS,
  displayState,
  remainingText,
  type DisplayState,
} from "../_training/certificate-format";
import { ServiceUnavailable, StateBadge } from "../_training/certificate-ui";
import { formatDate } from "../_training/ui";
import { DownloadButton } from "./download-button";

/**
 * A learner's own certificates (redesign of the Stage 11.10 page). Display only: the database
 * selects them by the signed-in user (app.my_certificates) and decides the state, the expiry
 * window, the days remaining and whether the PDF may be downloaded now. Never ids as text,
 * storage keys or verification codes; no revocation reasons (staff only).
 */

const DISPLAY_ORDER: DisplayState[] = ["valid", "expiring_soon", "expired", "revoked"];
const ACCENT: Record<DisplayState, string> = {
  valid: "bg-emerald-500",
  expiring_soon: "bg-amber-500",
  expired: "bg-orange-500",
  revoked: "bg-red-500",
};
const HINTS: Record<DisplayState, string> = {
  valid: "Not expiring within 90 days",
  expiring_soon: "Valid, expires within 90 days",
  expired: "Past the expiry date",
  revoked: "No longer valid",
};

export function MyCertificatesView({
  slug: s,
  orgName,
  role,
  certificates,
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  /** null: the certificate service is temporarily unavailable. */
  certificates: MyCertificate[] | null;
}) {
  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={orgName} role={role} current="my-certificates" />

      {/* Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="max-w-2xl min-w-0">
          <p className="text-sm font-medium break-words text-brand-700 dark:text-brand-300">
            Issued by {orgName}
          </p>
          <h2 className="mt-1 text-2xl font-semibold tracking-tight text-[var(--ui-text)]">
            My certificates
          </h2>
          <p className="mt-1.5 text-sm text-[var(--ui-text-muted)]">
            View the certificates you have earned and download them as PDF. Anyone can check a
            certificate with the verification link printed on the PDF.
          </p>
        </div>
        <nav aria-label="Related pages" className="flex flex-wrap gap-2">
          <Link href={`/org/${s}/my-progress`} className={linkButton}>
            My progress
          </Link>
          <Link href={`/org/${s}/my-training`} className={linkButton}>
            My training
          </Link>
          <Link href={`/org/${s}/my-report`} className={linkButton}>
            My report
          </Link>
        </nav>
      </div>

      {certificates === null ? (
        <ServiceUnavailable what="Your certificates" />
      ) : certificates.length === 0 ? (
        <div className="ui-card">
          <EmptyState icon="my-certificates" title="No certificates yet">
            Certificates appear here once they have been issued. When you meet all the requirements
            of a program, your coordinator can issue one. See what is left on{" "}
            <Link
              href={`/org/${s}/my-progress`}
              className="font-medium text-[var(--ui-text)] underline underline-offset-4"
            >
              My progress
            </Link>
            .
          </EmptyState>
        </div>
      ) : (
        <>
          <Summary certificates={certificates} />
          <section aria-labelledby="certificates-title" className="flex flex-col gap-4">
            <h3 id="certificates-title" className="text-lg font-semibold text-[var(--ui-text)]">
              Certificates{" "}
              <span className="text-base font-normal text-[var(--ui-text-subtle)] tabular-nums">
                ({certificates.length})
              </span>
            </h3>
            <ul className="grid gap-4 md:grid-cols-2">
              {certificates.map((c) => (
                <CertificateCard key={c.number} slug={s} orgName={orgName} certificate={c} />
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}

const linkButton = "ui-btn ui-btn-secondary min-h-10 px-3 text-sm";

/** One count per display state: every certificate is counted exactly once. */
function Summary({ certificates }: { certificates: MyCertificate[] }) {
  const count = (st: DisplayState) => certificates.filter((c) => displayState(c) === st).length;
  return (
    <ul aria-label="Certificate summary" className="grid grid-cols-2 gap-3 md:grid-cols-5">
      <li className="ui-card col-span-2 px-4 py-3 md:col-span-1">
        <p className="text-xs text-[var(--ui-text-subtle)]">Total</p>
        <p className="mt-0.5 text-2xl font-semibold text-[var(--ui-text)] tabular-nums">
          {certificates.length}
        </p>
        <p className="mt-0.5 text-xs text-[var(--ui-text-subtle)]">Issued to you</p>
      </li>
      {DISPLAY_ORDER.map((st) => (
        <li key={st} className="ui-card px-4 py-3">
          <p className="flex items-center gap-1.5 text-xs text-[var(--ui-text-subtle)]">
            <span aria-hidden="true" className={`size-2 rounded-full ${ACCENT[st]}`} />
            {DISPLAY_STATE_LABELS[st]}
          </p>
          <p className="mt-0.5 text-2xl font-semibold text-[var(--ui-text)] tabular-nums">
            {count(st)}
          </p>
          <p className="mt-0.5 text-xs text-[var(--ui-text-subtle)]">{HINTS[st]}</p>
        </li>
      ))}
    </ul>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-[var(--ui-text-subtle)]">{label}</dt>
      <dd className="break-words text-[var(--ui-text)]">{children}</dd>
    </div>
  );
}

function CertificateCard({
  slug: s,
  orgName,
  certificate: c,
}: {
  slug: string;
  orgName: string;
  certificate: MyCertificate;
}) {
  const st = displayState(c);
  const revoked = c.state === "revoked";
  const remaining = remainingText(c);
  const titleId = `certificate-${c.id}-title`;
  const download = c.canDownload
    ? `/org/${encodeURIComponent(s)}/certificates/${encodeURIComponent(c.id)}/download`
    : null;

  return (
    <li className="h-full">
      <article
        aria-labelledby={titleId}
        className="ui-card relative flex h-full flex-col overflow-hidden"
      >
        <span aria-hidden="true" className={`absolute inset-x-0 top-0 h-1 ${ACCENT[st]}`} />
        {/* Certificate-style inner frame */}
        <div className="m-3 mb-0 flex flex-1 flex-col gap-4 rounded-control border border-[var(--ui-border)] px-4 pt-4 pb-4 sm:px-5">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="flex size-10 shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-700 ring-1 ring-brand-200 dark:bg-brand-950 dark:text-brand-300 dark:ring-brand-800"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.6}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-5"
              >
                <path d="M12 15a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm-3 0-1.5 6L12 19l4.5 2L15 15" />
              </svg>
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h4
                  id={titleId}
                  className={`min-w-0 font-semibold break-words ${revoked ? "text-[var(--ui-text-muted)]" : "text-[var(--ui-text)]"}`}
                >
                  {c.title}
                </h4>
                <StateBadge state={st} />
              </div>
              <p className="mt-0.5 text-sm break-words text-[var(--ui-text-muted)]">
                {c.programName}
              </p>
            </div>
          </div>

          <dl className="grid gap-x-4 gap-y-3 text-sm sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-0.5 sm:col-span-2">
              <dt className="text-xs text-[var(--ui-text-subtle)]">Certificate number</dt>
              <dd className="font-mono text-sm break-all text-[var(--ui-text)]">{c.number}</dd>
            </div>
            <Detail label="Issued by">{orgName}</Detail>
            <Detail label="Issued on">
              <time dateTime={c.issuedAt.toISOString()} className="tabular-nums">
                {formatDate(c.issuedAt)}
              </time>
            </Detail>
            <Detail label="Validity">
              {revoked ? (
                c.expiresAt ? (
                  <>
                    Expiry date{" "}
                    <time dateTime={c.expiresAt.toISOString()} className="tabular-nums">
                      {formatDate(c.expiresAt)}
                    </time>
                  </>
                ) : (
                  "No expiry date"
                )
              ) : (
                <span
                  className={
                    st === "expiring_soon"
                      ? "font-medium text-amber-700 dark:text-amber-300"
                      : st === "expired"
                        ? "font-medium text-orange-700 dark:text-orange-300"
                        : ""
                  }
                >
                  {remaining}
                </span>
              )}
            </Detail>
            {revoked && c.revokedAt && (
              <Detail label="Revoked on">
                <time dateTime={c.revokedAt.toISOString()} className="tabular-nums">
                  {formatDate(c.revokedAt)}
                </time>
              </Detail>
            )}
          </dl>

          {revoked && (
            <p className="rounded-control border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200">
              This certificate was revoked
              {c.revokedAt ? ` on ${formatDate(c.revokedAt)}` : ""} and is no longer valid. Please
              contact your coordinator if you have questions.
            </p>
          )}
        </div>

        {/* Download */}
        <div className="mt-auto flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          {download ? (
            <>
              <p className="text-xs text-[var(--ui-text-subtle)]">PDF with a verification link</p>
              <DownloadButton href={download} number={c.number} />
            </>
          ) : (
            <p className="flex items-start gap-2 text-xs text-[var(--ui-text-muted)]">
              <span aria-hidden="true" className="font-semibold">
                ⊘
              </span>
              {revoked
                ? "PDF download is not available for a revoked certificate."
                : "PDF download is not available."}
            </p>
          )}
        </div>
      </article>
    </li>
  );
}
