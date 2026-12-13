"use client";

import { useEffect, useState } from "react";

/**
 * The certificate PDF link (same plain link and route as before: the route checks access again
 * and redirects to a short-lived file link that downloads as an attachment). After a click the
 * button shows "Preparing…" for a few seconds and ignores further clicks, so the download is not
 * requested twice by accident. It does not fetch anything itself.
 */
export function DownloadButton({ href, number }: { href: string; number: string }) {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const t = setTimeout(() => setBusy(false), 5000);
    return () => clearTimeout(t);
  }, [busy]);

  return (
    <a
      href={href}
      onClick={(e) => {
        if (busy) e.preventDefault();
        else setBusy(true);
      }}
      aria-disabled={busy || undefined}
      className={`ui-btn ui-btn-primary min-h-10 w-full text-sm sm:w-auto ${busy ? "cursor-progress opacity-70" : ""}`}
    >
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="size-4"
      >
        <path d="M8 2.5v8m0 0-3-3m3 3 3-3M3 13.5h10" />
      </svg>
      {busy ? "Preparing download…" : "Download certificate"}
      <span className="sr-only"> (PDF, certificate {number})</span>
    </a>
  );
}
