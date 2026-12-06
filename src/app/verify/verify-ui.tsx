import type { Metadata } from "next";
import type { PublicVerification } from "@/server/training/certificate-verification";
import {
  CERTIFICATE_STATE_LABELS,
  VERIFICATION_HEADLINES,
  verificationExpiryLabel,
} from "../org/[slug]/_training/certificate-format";

/**
 * Public certificate verification UI (Stage 11.7). No sign-in. Shows only what
 * app.verify_certificate returns (the minimum details) - never ids, emails or reasons.
 */

/** Never sent as a referrer (the URL may contain a code); never indexed by search engines. */
export const VERIFY_METADATA: Metadata = {
  title: "Verify a certificate",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

const formatDate = (d: Date) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(d);

const TONE = {
  valid:
    "border-green-300 bg-green-50 text-green-900 dark:border-green-800 dark:bg-green-950 dark:text-green-100",
  expired:
    "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100",
  revoked:
    "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100",
} as const;

export function VerifyForm({ error }: { error?: string }) {
  return (
    <form action="/verify" method="get" className="flex flex-col gap-2">
      <label htmlFor="code" className="text-sm font-medium">
        Verification code
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id="code"
          name="code"
          required
          maxLength={64}
          autoComplete="off"
          spellCheck={false}
          placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
          aria-describedby={error ? "code-error" : undefined}
          className="min-w-0 flex-1 rounded-md border border-zinc-300 px-3 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-900"
        />
        <button
          type="submit"
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          Verify
        </button>
      </div>
      {error && (
        <p id="code-error" role="alert" className="text-sm text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
      <p className="text-xs text-zinc-500">
        The code is printed on the certificate, next to the verification link.
      </p>
    </form>
  );
}

export function VerificationResult({ result }: { result: PublicVerification }) {
  const rows: [string, string][] = [
    ["Certificate", result.title],
    ["Awarded to", result.holderName || "Name not recorded"],
    ["Issued by", result.organizationName],
    ["Certificate number", result.number],
    ["Issued", formatDate(result.issuedAt)],
    [
      verificationExpiryLabel(result.state),
      result.expiresAt ? formatDate(result.expiresAt) : "Does not expire",
    ],
  ];
  if (result.revokedAt) rows.push(["Revoked", formatDate(result.revokedAt)]);
  return (
    <section aria-live="polite" className={`rounded-lg border p-5 ${TONE[result.state]}`}>
      <p className="text-xs font-semibold tracking-wide uppercase">
        {CERTIFICATE_STATE_LABELS[result.state]}
      </p>
      <h2 className="mt-1 text-lg font-semibold">{VERIFICATION_HEADLINES[result.state]}</h2>
      <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="font-medium opacity-80">{label}</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function NotFoundResult() {
  return (
    <section
      aria-live="polite"
      className="rounded-lg border border-zinc-300 p-5 dark:border-zinc-700"
    >
      <h2 className="text-lg font-semibold">No certificate matches this code.</h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        Check the code on the certificate and try again. A certificate that cannot be found here
        should not be relied on.
      </p>
    </section>
  );
}

export function RateLimitedResult() {
  return (
    <section
      aria-live="polite"
      className="rounded-lg border border-zinc-300 p-5 dark:border-zinc-700"
    >
      <h2 className="text-lg font-semibold">Too many checks.</h2>
      <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
        Please wait a few minutes and try again.
      </p>
    </section>
  );
}
