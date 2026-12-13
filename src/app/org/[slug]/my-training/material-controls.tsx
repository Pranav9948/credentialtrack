"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { markFileDoneAction, markVideoWatchedAction } from "./material-actions";

/**
 * Stage 12.11 learner material controls (My training).
 *
 * OpenFileButton: a normal link to /org/{slug}/materials/{id}/open (which checks access and, for
 * a learner, records that the file was opened). After the click the page data is refreshed.
 *
 * MarkFileDoneButton: opening alone never completes a file (drizzle/0043). After opening it, the
 * learner presses "Mark as done"; the database accepts it only for a file they opened.
 *
 * VideoMaterial: plays an MP4 in the page. Nothing loads until "Watch video" is clicked. It
 * counts the seconds actually played (skipping ahead does not count) and, when the video ends
 * with at least WATCHED_SHARE of it played, asks the server to mark it completed.
 */

/** Share of a video that must have been played for "watched to the end" (allows small gaps). */
const WATCHED_SHARE = 0.95;

const OPEN_ICON = (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.5}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className="size-3.5"
  >
    <path d="M9.5 2.5h4v4m0-4L7.5 8.5M6 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V10" />
  </svg>
);

export function OpenFileButton({
  slug,
  materialId,
  title,
  completed,
  emphasis = false,
}: {
  slug: string;
  materialId: string;
  title: string;
  completed: boolean;
  /** The learner's next material: shown as the main (green) button. */
  emphasis?: boolean;
}) {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <a
      href={`/org/${slug}/materials/${materialId}/open`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => {
        // The open link records the progress; fetch the page data again shortly after.
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => router.refresh(), 1500);
      }}
      aria-label={`${completed ? "Open again" : "Open"}: ${title} (opens in a new tab)`}
      className={`ui-btn ${emphasis ? "ui-btn-primary" : "ui-btn-secondary"} min-h-10 shrink-0 gap-1.5 px-4 text-sm`}
    >
      {completed ? "Open again" : "Open"}
      {OPEN_ICON}
    </a>
  );
}

/** "Mark as done" for a file: enabled once the learner has opened it. */
export function MarkFileDoneButton({
  slug,
  materialId,
  title,
  opened,
}: {
  slug: string;
  materialId: string;
  title: string;
  /** Has the learner opened the file (state "started")? */
  opened: boolean;
}) {
  const [status, setStatus] = useState<"idle" | "saving" | "error">("idle");
  const [pending, startTransition] = useTransition();
  const busy = pending || status === "saving";
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={!opened || busy}
        onClick={() => {
          setStatus("saving");
          startTransition(async () => {
            try {
              const result = await markFileDoneAction(slug, materialId);
              setStatus(result.completed ? "idle" : "error");
            } catch {
              setStatus("error");
            }
          });
        }}
        aria-label={`Mark as done: ${title}`}
        className="ui-btn ui-btn-secondary min-h-10 shrink-0 gap-1.5 px-4 text-sm disabled:cursor-not-allowed disabled:opacity-60"
      >
        {busy ? "Saving…" : "Mark as done"}
      </button>
      <span aria-live="polite" className="text-xs text-[var(--ui-text-muted)]">
        {status === "error" ? (
          <span className="text-red-700 dark:text-red-400">
            Could not save. Open the file first, then try again.
          </span>
        ) : !opened ? (
          "Open the file first"
        ) : null}
      </span>
    </span>
  );
}

type WatchStatus = "idle" | "saving" | "done" | "skipped" | "error";

export function VideoMaterial({
  slug,
  materialId,
  title,
  completed,
  emphasis = false,
}: {
  slug: string;
  materialId: string;
  title: string;
  completed: boolean;
  /** The learner's next material: shown as the main (green) button. */
  emphasis?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [percent, setPercent] = useState(0);
  const [status, setStatus] = useState<WatchStatus>(completed ? "done" : "idle");
  const [, startTransition] = useTransition();
  const played = useRef(new Set<number>());
  const last = useRef<number | null>(null);
  const src = `/org/${slug}/materials/${materialId}/open?mode=watch`;

  const share = (v: HTMLVideoElement) =>
    Number.isFinite(v.duration) && v.duration > 0
      ? played.current.size / Math.max(1, Math.ceil(v.duration))
      : 0;

  function onTimeUpdate(v: HTMLVideoElement) {
    const t = v.currentTime;
    // Count only normal playback (small forward steps), never a jump ahead.
    if (last.current !== null && t >= last.current && t - last.current <= 2) {
      for (let s = Math.floor(last.current); s <= Math.floor(t); s++) played.current.add(s);
    }
    last.current = t;
    setPercent(Math.min(100, Math.floor(share(v) * 100)));
  }

  function onEnded(v: HTMLVideoElement) {
    if (status === "done" || status === "saving") return;
    if (share(v) < WATCHED_SHARE) {
      setStatus("skipped");
      return;
    }
    setStatus("saving");
    startTransition(async () => {
      try {
        const result = await markVideoWatchedAction(slug, materialId);
        setStatus(result.completed ? "done" : "error");
      } catch {
        setStatus("error");
      }
    });
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`${completed ? "Watch again" : "Watch video"}: ${title}`}
        className={`ui-btn ${emphasis ? "ui-btn-primary" : "ui-btn-secondary"} min-h-10 shrink-0 gap-1.5 px-4 text-sm`}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5" fill="currentColor">
          <path d="M5 3.2v9.6a.6.6 0 0 0 .9.5l7.6-4.8a.6.6 0 0 0 0-1L5.9 2.7a.6.6 0 0 0-.9.5Z" />
        </svg>
        {completed ? "Watch again" : "Watch video"}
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
        className="aspect-video w-full rounded-control bg-black"
        aria-label={title}
        onSeeking={(e) => {
          last.current = e.currentTarget.currentTime;
        }}
        onTimeUpdate={(e) => onTimeUpdate(e.currentTarget)}
        onEnded={(e) => onEnded(e.currentTarget)}
      >
        Your browser cannot play this video. Use “Download” to watch it on your device.
      </video>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
        <p aria-live="polite" className="text-[var(--ui-text-muted)]">
          {status === "done" ? (
            <span className="font-medium text-emerald-700 dark:text-emerald-400">
              ✓ Completed - well done!
            </span>
          ) : status === "saving" ? (
            "Saving your progress…"
          ) : status === "skipped" ? (
            <span className="text-amber-700 dark:text-amber-400">
              Some parts were skipped ({percent}% watched). Watch the whole video to complete it.
            </span>
          ) : status === "error" ? (
            <span className="text-red-700 dark:text-red-400">
              Your progress could not be saved. Please refresh the page and try again.
            </span>
          ) : (
            <>Watched {percent}% · it is marked completed when you reach the end</>
          )}
        </p>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="text-sm text-[var(--ui-text-muted)] underline hover:text-[var(--ui-text)]"
        >
          Close video
        </button>
      </div>
    </div>
  );
}
