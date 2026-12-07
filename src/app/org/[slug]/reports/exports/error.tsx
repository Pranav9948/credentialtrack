"use client";

/**
 * Error state (Stage 8.6 pattern; Stage 12.3 reports, 12.6 exports). Shown when loading fails unexpectedly; no
 * technical details are displayed (they are logged on the server). Access problems are not
 * errors: they already redirect to the sign-in, "access denied" or "not found" pages.
 */
export default function PageError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <div className="flex flex-col items-start gap-3">
        <h1 className="text-lg font-semibold">Something went wrong</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          This page could not be loaded. Please try again in a moment.
        </p>
        <button
          type="button"
          onClick={() => reset()}
          className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
        >
          Try again
        </button>
      </div>
    </main>
  );
}
