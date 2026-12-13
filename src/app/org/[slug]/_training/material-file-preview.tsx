"use client";

import { useEffect, useState } from "react";
import {
  FILE_TYPES,
  HEAD_BYTES,
  checkDeclaredFile,
  kindForMimeType,
  matchesHead,
  type FileKind,
} from "@/lib/file-rules";
import { formatBytes } from "./material-format";
import { PRECHECK_MESSAGES, declaredMimeType } from "./material-upload";

/**
 * Shows the chosen file BEFORE it is uploaded, entirely in this browser (nothing is sent):
 * PDFs, images and MP4 videos are displayed; Word, Excel and PowerPoint cannot be displayed by a
 * browser, so their details are shown instead. The same quick checks as the upload (type, name,
 * size, and the file's first bytes) run here, so a wrong file is caught before uploading. The
 * server still checks every file completely after the upload.
 *
 * Give it a new `key` for every chosen file, so each file starts with a fresh preview.
 */
export type PreviewStatus =
  | { state: "checking" }
  | { state: "invalid"; message: string }
  | { state: "ready"; kind: FileKind };

type Display =
  { kind: "pdf" | "image" | "video"; url: string } | { kind: "office" } | { kind: "none" };

export function MaterialFilePreview({
  file,
  onStatus,
}: {
  file: File;
  onStatus: (status: PreviewStatus) => void;
}) {
  const [status, setStatus] = useState<PreviewStatus>({ state: "checking" });
  const [display, setDisplay] = useState<Display>({ kind: "none" });
  const [videoInfo, setVideoInfo] = useState<string | null>(null);
  const [videoError, setVideoError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    const report = (next: PreviewStatus) => {
      if (cancelled) return;
      setStatus(next);
      onStatus(next);
    };

    (async () => {
      const mimeType = declaredMimeType(file);
      const check = checkDeclaredFile({ fileName: file.name, mimeType, sizeBytes: file.size });
      if (!check.ok) {
        report({
          state: "invalid",
          message:
            PRECHECK_MESSAGES[check.problem as keyof typeof PRECHECK_MESSAGES] ??
            "This file cannot be uploaded.",
        });
        return;
      }
      const kind = check.kind;
      const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
      if (cancelled) return;
      if (!matchesHead(head, kind)) {
        report({
          state: "invalid",
          message: `This file is not a real ${FILE_TYPES[kind].label} (its content does not match its name). Choose another file.`,
        });
        return;
      }
      // Show it with its checked type (never as anything the browser could run).
      const shown =
        kind === "pdf"
          ? "pdf"
          : kind === "png" || kind === "jpeg"
            ? "image"
            : kind === "mp4"
              ? "video"
              : "office";
      if (shown === "office") {
        setDisplay({ kind: "office" });
      } else {
        url = URL.createObjectURL(new Blob([file], { type: FILE_TYPES[kind].mimeType }));
        setDisplay({ kind: shown, url });
      }
      report({ state: "ready", kind });
    })().catch(() => report({ state: "invalid", message: "This file could not be read." }));

    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
    // onStatus is a setter from the parent; the preview depends on the file only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  const kind = kindForMimeType(declaredMimeType(file));
  return (
    <section
      aria-label="File preview"
      className="flex flex-col gap-3 rounded-card border border-[var(--ui-border)] bg-[var(--ui-surface-muted)] p-3"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium break-all text-[var(--ui-text)]">{file.name}</p>
        <p className="text-xs text-[var(--ui-text-subtle)]">
          {kind ? FILE_TYPES[kind].label : "Unknown type"} · {formatBytes(file.size)}
          {videoInfo && ` · ${videoInfo}`}
        </p>
      </div>

      {status.state === "checking" && (
        <p role="status" className="text-[var(--ui-text-subtle)]">
          Checking the file…
        </p>
      )}
      {status.state === "invalid" && (
        <p role="alert" className="text-red-700 dark:text-red-300">
          {status.message}
        </p>
      )}

      {status.state === "ready" && display.kind === "pdf" && (
        <iframe
          src={display.url}
          title={`Preview of ${file.name}`}
          className="h-[28rem] w-full rounded border border-[var(--ui-border)] bg-white"
        />
      )}
      {status.state === "ready" && display.kind === "image" && (
        // eslint-disable-next-line @next/next/no-img-element -- a local file preview (blob: URL)
        <img
          src={display.url}
          alt={`Preview of ${file.name}`}
          className="max-h-[28rem] w-auto max-w-full self-start rounded border border-[var(--ui-border)]"
        />
      )}
      {status.state === "ready" && display.kind === "video" && (
        <>
          <video
            src={display.url}
            controls
            playsInline
            preload="metadata"
            className="aspect-video w-full max-w-3xl rounded-md bg-black"
            aria-label={`Preview of ${file.name}`}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              const total = Math.round(v.duration);
              const time = Number.isFinite(total)
                ? `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
                : null;
              const size = v.videoWidth ? `${v.videoWidth}×${v.videoHeight}` : null;
              setVideoInfo([time, size].filter(Boolean).join(" · ") || null);
            }}
            onError={() => setVideoError(true)}
          />
          {videoError ? (
            <p role="alert" className="text-amber-700 dark:text-amber-300">
              This browser cannot play this video. Learners may not be able to watch it in the page
              either (they can still download it). Consider exporting it again as a standard MP4
              (H.264 video, AAC audio).
            </p>
          ) : (
            <p className="text-xs text-[var(--ui-text-subtle)]">
              Play the video to check it before uploading.
            </p>
          )}
        </>
      )}
      {status.state === "ready" && display.kind === "office" && (
        <p className="text-[var(--ui-text-muted)]">
          Word, Excel and PowerPoint files cannot be shown in the browser before uploading. Check
          that the file name, type and size above are the ones you expect. After the upload, use
          “Open” to check the file.
        </p>
      )}
    </section>
  );
}
