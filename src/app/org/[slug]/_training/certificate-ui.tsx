import type { ReactNode } from "react";
import {
  REVOCATION_REASON_MAX,
  REVOCATION_REASON_MIN,
  type CertificateRevocation,
  type CertificateView,
} from "@/server/training/certificates";
import { AppError } from "@/server/errors";
import { ActionForm } from "./action-form";
import type { TrainingFormState } from "./actions";
import {
  DISPLAY_STATE_LABELS,
  displayState,
  remainingText,
  type DisplayState,
} from "./certificate-format";
import { formatDate, inputClass, listClass } from "./ui";

/**
 * Certificates of one enrollment (Stage 11.6), server-rendered, for staff and the learner.
 * Shows the number, title, issue date, expiry and state - never the verification code.
 * Stage 11.7: an optional "Download PDF" link per certificate (downloadHref; null = not offered).
 * It is a plain link to the download route, which checks access in the database again.
 * Stage 11.8: one of Valid / Expiring soon / Expired / Revoked, with the days remaining.
 */
export const STATE_TONE: Record<DisplayState, string> = {
  valid:
    "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:ring-emerald-900",
  expiring_soon:
    "bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:ring-amber-900",
  expired:
    "bg-orange-50 text-orange-800 ring-orange-200 dark:bg-orange-950/60 dark:text-orange-200 dark:ring-orange-900",
  revoked:
    "bg-red-50 text-red-800 ring-red-200 dark:bg-red-950/60 dark:text-red-200 dark:ring-red-900",
};
const STATE_DOT: Record<DisplayState, string> = {
  valid: "bg-emerald-500 dark:bg-emerald-400",
  expiring_soon: "bg-amber-500 dark:bg-amber-400",
  expired: "bg-orange-500 dark:bg-orange-400",
  revoked: "bg-red-500 dark:bg-red-400",
};

export function StateBadge({ state }: { state: DisplayState }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${STATE_TONE[state]}`}
    >
      <span aria-hidden="true" className={`size-1.5 rounded-full ${STATE_DOT[state]}`} />
      {DISPLAY_STATE_LABELS[state]}
    </span>
  );
}

export function CertificateList({
  certificates,
  empty = "No certificate has been issued yet.",
  downloadHref,
  details,
}: {
  certificates: readonly CertificateView[];
  empty?: string;
  downloadHref?: (certificate: CertificateView) => string | null;
  /** Stage 11.9: extra staff-only content per certificate (revocation details / revoke form). */
  details?: (certificate: CertificateView) => ReactNode;
}) {
  if (certificates.length === 0) return <p className="text-sm text-zinc-500">{empty}</p>;
  return (
    <ul className={listClass}>
      {certificates.map((c) => {
        const href = downloadHref?.(c) ?? null;
        return (
          <li
            key={c.number}
            className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 p-3 text-sm"
          >
            <span className="min-w-0">
              <span className="font-medium break-words">{c.title}</span>
              <span className="block font-mono text-xs break-all text-zinc-600 dark:text-zinc-400">
                {c.number}
              </span>
            </span>
            <StateBadge state={displayState(c)} />
            <span className="w-full text-xs text-zinc-500">
              Issued {formatDate(c.issuedAt)}
              {c.state !== "revoked" ? ` · ${remainingText(c)}` : ""}
              {c.revokedAt ? ` · Revoked ${formatDate(c.revokedAt)}` : ""}
            </span>
            {href && (
              // Plain <a>: the route handler redirects to a short-lived file link (no prefetch).
              <a
                href={href}
                className="text-xs font-medium text-blue-700 underline hover:text-blue-900 dark:text-blue-300 dark:hover:text-blue-100"
              >
                Download PDF<span className="sr-only"> of certificate {c.number}</span>
              </a>
            )}
            {details && <div className="w-full">{details(c)}</div>}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Stage 11.9 (staff only: owner/admin/coordinator): who revoked a certificate, when and why. The
 * reason is private - it is never shown to learners or on public verification.
 */
export function RevocationDetails({ revocation }: { revocation: CertificateRevocation }) {
  return (
    <dl className="mt-1 grid gap-x-3 gap-y-0.5 rounded border border-red-200 bg-red-50 p-2 text-xs text-red-950 sm:grid-cols-[auto_1fr] dark:border-red-900 dark:bg-red-950/40 dark:text-red-100">
      <dt className="font-medium">Revoked on</dt>
      <dd>{formatDate(revocation.revokedAt)}</dd>
      <dt className="font-medium">Revoked by</dt>
      <dd className="break-words">{revocation.revokedByName || "(former member)"}</dd>
      <dt className="font-medium">Reason (staff only)</dt>
      <dd className="break-words whitespace-pre-wrap">{revocation.reason}</dd>
    </dl>
  );
}

/**
 * Stage 11.9: the revoke form for one certificate (shown only to owner/admin/coordinator and
 * only while it is not revoked). A reason is required; the browser asks for confirmation; the
 * database checks everything again and refuses a second revocation.
 */
export function RevokeCertificateForm({
  certificate,
  action,
}: {
  certificate: Pick<CertificateView, "number">;
  action: (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;
}) {
  return (
    <details className="mt-1 text-sm">
      <summary className="cursor-pointer text-red-700 dark:text-red-300">
        Revoke certificate
      </summary>
      <p className="mt-1 text-xs text-zinc-500">
        Revoking is permanent and cannot be undone. The certificate stays in the history and public
        verification will show it as revoked. The reason is visible to staff only.
      </p>
      <ActionForm
        action={action}
        submitLabel="Revoke certificate"
        variant="danger"
        confirmText={`Permanently revoke certificate ${certificate.number}? This cannot be undone.`}
        lockAfterSuccess
        className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-start"
      >
        <input
          name="reason"
          placeholder={`Reason (${REVOCATION_REASON_MIN}-${REVOCATION_REASON_MAX} characters, required)`}
          minLength={REVOCATION_REASON_MIN}
          maxLength={REVOCATION_REASON_MAX}
          required
          aria-label={`Reason for revoking certificate ${certificate.number} (required)`}
          className={`${inputClass} w-full sm:flex-1`}
        />
      </ActionForm>
    </details>
  );
}

/** Stage 11.10: whether a loader failed because the service is temporarily unavailable (503). */
export function isServiceUnavailable(error: unknown): boolean {
  return error instanceof AppError && error.code === "UNAVAILABLE";
}

/**
 * Stage 11.10: the "temporarily unavailable" state (503) of the certificate pages - shown in
 * place of the content when the database cannot be reached. No technical details.
 */
export function ServiceUnavailable({ what = "Certificates" }: { what?: string }) {
  return (
    <div
      role="alert"
      className="rounded-card border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-100"
    >
      <p className="font-medium">{what} are temporarily unavailable.</p>
      <p>Please try again in a moment. Nothing has been changed.</p>
    </div>
  );
}
