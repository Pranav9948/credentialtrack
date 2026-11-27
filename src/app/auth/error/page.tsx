import Link from "next/link";

export const metadata = { title: "Sign-in problem" };

/** Shown when sign-in is cancelled or fails. Details are logged on the server, not shown here. */
export default function AuthErrorPage() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-2xl font-semibold">Sign-in didn&apos;t complete</h1>
      <p className="max-w-md text-zinc-600 dark:text-zinc-400">
        The sign-in was cancelled, took too long, or could not be verified. Please try again.
      </p>
      <div className="flex gap-3">
        {/* Plain <a>: /auth/login is a route handler that redirects to Cognito. */}
        <a
          href="/auth/login"
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          Try again
        </a>
        <Link
          href="/"
          className="rounded-md border border-zinc-300 px-4 py-2 text-sm font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
        >
          Home
        </Link>
      </div>
    </main>
  );
}
