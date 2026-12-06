import Link from "next/link";

/**
 * Not found (Stage 11.10) for the certificate register and a certificate's page: an unknown
 * certificate, a malformed id, another organization's certificate and an unknown organization
 * all look exactly the same (nothing reveals whether something exists elsewhere).
 */
export default function CertificateNotFound() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <div className="flex flex-col items-start gap-3">
        <h1 className="text-lg font-semibold">Certificate not found</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          This certificate does not exist, or you do not have access to it.
        </p>
        <Link href="/orgs" className="text-sm underline">
          Back to your organizations
        </Link>
      </div>
    </main>
  );
}
