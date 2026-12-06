import { redirect } from "next/navigation";
import { Suspense } from "react";
import { normalizeVerificationCode } from "@/server/training/certificate-verification";
import { VERIFY_METADATA, VerifyForm } from "./verify-ui";

export const metadata = VERIFY_METADATA;

/**
 * GET /verify[?code=...]   (Stage 11.7) - public, no sign-in.
 * A form for the verification code. A well-formed code goes to /verify/{code} (the canonical
 * link printed on the PDF), which does the lookup. A malformed one is refused here without a
 * database query.
 */
export default function VerifyPage({ searchParams }: PageProps<"/verify">) {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-6 py-10">
      <div>
        <h1 className="text-2xl font-semibold">Verify a certificate</h1>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          Enter the verification code printed on a certificate to see whether it is currently valid.
        </p>
      </div>
      <Suspense fallback={<VerifyForm />}>
        <CodeFromQuery searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function CodeFromQuery({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { code } = await searchParams;
  if (typeof code !== "string") return <VerifyForm />;
  const normalized = normalizeVerificationCode(code);
  if (normalized) redirect(`/verify/${normalized}`);
  return (
    <VerifyForm error="That is not a valid verification code. It has 24 letters and digits (0-9, A-F), usually in groups of four." />
  );
}
