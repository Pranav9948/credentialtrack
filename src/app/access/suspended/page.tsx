import Link from "next/link";

export const metadata = { title: "Organization suspended" };

/** Shown to members of a suspended organization. Their data is kept, but access is paused. */
export default function SuspendedPage() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-2xl font-semibold">Organization suspended</h1>
      <p className="max-w-md text-zinc-600 dark:text-zinc-400">
        This organization is currently suspended, so its pages are unavailable. Your data is kept
        safe. Please contact your organization owner or CredentialTrack support.
      </p>
      <Link href="/dashboard" className="text-sm font-medium hover:underline">
        Back to dashboard
      </Link>
    </main>
  );
}
