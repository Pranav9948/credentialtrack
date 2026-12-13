"use client";

import Link from "next/link";
import { useParams } from "next/navigation";

/**
 * Shown when the program id is unknown - or belongs to another organization, which the
 * services treat the same way (no hint that it exists).
 */
export default function ProgramNotFound() {
  const { slug } = useParams<{ slug: string }>();
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <div className="ui-card flex flex-col items-center gap-3 px-6 py-12 text-center">
        <span
          aria-hidden="true"
          className="flex size-12 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-xl font-semibold text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
        >
          ?
        </span>
        <h1 className="text-lg font-semibold text-[var(--ui-text)]">Program not found</h1>
        <p className="max-w-sm text-sm text-[var(--ui-text-muted)]">
          This program does not exist in this organization, or it may have been removed.
        </p>
        {slug && (
          <Link
            href={`/org/${encodeURIComponent(slug)}/programs`}
            className="ui-btn ui-btn-secondary mt-1"
          >
            Back to programs
          </Link>
        )}
      </div>
    </main>
  );
}
