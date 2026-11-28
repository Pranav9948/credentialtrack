import Link from "next/link";

export const metadata = { title: "Access denied" };

/** Shown when a member's role does not allow an action. No organization details are shown. */
export default function ForbiddenPage() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-2xl font-semibold">Access denied</h1>
      <p className="max-w-md text-zinc-600 dark:text-zinc-400">
        Your role in this organization does not allow this. Ask an organization admin if you need
        access.
      </p>
      <Link href="/dashboard" className="text-sm font-medium hover:underline">
        Back to dashboard
      </Link>
    </main>
  );
}
