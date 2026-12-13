"use client";

import { useState } from "react";

/**
 * Plays an MP4 course material in the page. Nothing is loaded until the person clicks "Watch":
 * only then the player asks /org/{slug}/materials/{id}/open?mode=watch, which checks access
 * again, audits the open and redirects to a 2-hour watch link. Closing removes the player.
 */
export function MaterialVideo({
  slug,
  materialId,
  title,
}: {
  slug: string;
  materialId: string;
  title: string;
}) {
  const [open, setOpen] = useState(false);
  const src = `/org/${slug}/materials/${materialId}/open?mode=watch`;

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="self-start text-sm font-medium underline"
        aria-label={`Watch video: ${title}`}
      >
        ▶ Watch video
      </button>
    );
  }
  return (
    <div className="flex w-full flex-col gap-2">
      <video
        src={src}
        controls
        autoPlay
        playsInline
        preload="metadata"
        className="aspect-video w-full max-w-3xl rounded-md bg-black"
        aria-label={title}
      >
        Your browser cannot play this video. Use “Download” to watch it on your device.
      </video>
      <button
        type="button"
        onClick={() => setOpen(false)}
        className="self-start text-sm text-zinc-500 underline"
      >
        Close video
      </button>
    </div>
  );
}
