"use client";

/**
 * Error state (Stage 8.6 pattern). Shown when loading fails unexpectedly; no
 * technical details are displayed (they are logged on the server). Access problems are not
 * errors: they already redirect to the sign-in, "access denied" or "not found" pages.
 * "Try again" uses retry(), which loads the page from the server again (reset() does not).
 */
export default function PageError({
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <div
        role="alert"
        className="ui-card flex flex-col items-center gap-3 border-red-200 px-6 py-12 text-center dark:border-red-900"
      >
        <span
          aria-hidden="true"
          className="flex size-12 items-center justify-center rounded-full bg-red-50 text-xl font-semibold text-red-600 dark:bg-red-950/70 dark:text-red-300"
        >
          !
        </span>
        <h1 className="text-lg font-semibold text-[var(--ui-text)]">Something went wrong</h1>
        <p className="max-w-sm text-sm text-[var(--ui-text-muted)]">
          This page could not be loaded. Please try again in a moment.
        </p>
        <button type="button" onClick={() => retry()} className="ui-btn ui-btn-secondary mt-1">
          Try again
        </button>
      </div>
    </main>
  );
}
