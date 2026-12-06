import Link from "next/link";
import { headers } from "next/headers";
import { Suspense } from "react";
import { clientAddress } from "@/server/rate-limit";
import {
  normalizeVerificationCode,
  verificationLimiter,
  verifyCertificate,
} from "@/server/training/certificate-verification";
import {
  NotFoundResult,
  RateLimitedResult,
  VERIFY_METADATA,
  VerificationResult,
  VerifyForm,
} from "../verify-ui";

export const metadata = VERIFY_METADATA;

/**
 * GET /verify/{code}   (Stage 11.7) - public, no sign-in. The link printed on a certificate PDF.
 * Shows the certificate's CURRENT state (valid / expired / revoked) and the minimum details, or
 * "no certificate matches" for a malformed or unknown code (indistinguishable). Rate limited per
 * client address. The code is never logged, audited or sent as a referrer (no-referrer).
 */
export default function VerifyCodePage({ params }: PageProps<"/verify/[code]">) {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-6 py-10">
      <div>
        <h1 className="text-2xl font-semibold">Certificate verification</h1>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          The current status, checked just now.
        </p>
      </div>
      <Suspense fallback={<p className="text-zinc-500">Checking…</p>}>
        <Result params={params} />
      </Suspense>
      <div className="flex flex-col gap-3 border-t border-zinc-200 pt-6 dark:border-zinc-800">
        <h2 className="text-sm font-semibold">Check another certificate</h2>
        <VerifyForm />
        <Link href="/" className="text-sm text-zinc-500 hover:underline">
          Home
        </Link>
      </div>
    </main>
  );
}

async function Result({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  if (!verificationLimiter.take(clientAddress(await headers()))) return <RateLimitedResult />;
  // decodeURIComponent can throw on a malformed escape: treat as "not a code".
  let raw: string;
  try {
    raw = decodeURIComponent(code);
  } catch {
    return <NotFoundResult />;
  }
  const normalized = normalizeVerificationCode(raw);
  const result = normalized ? await verifyCertificate(normalized) : null;
  return result ? <VerificationResult result={result} /> : <NotFoundResult />;
}
