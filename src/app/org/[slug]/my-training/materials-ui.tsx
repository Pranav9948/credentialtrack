import Link from "next/link";
import { kindForMimeType, type FileKind } from "@/lib/file-rules";
import {
  isVideo,
  materialState,
  type CourseGroup,
  type MaterialState,
  type MyCourseMaterial,
  type ProgressCount,
} from "@/server/training/material-progress";
import { fileTypeLabel, formatBytes } from "../_training/material-format";
import { MarkFileDoneButton, OpenFileButton, VideoMaterial } from "./material-controls";

/**
 * Stage 12.11 display pieces for the learner's course materials (My training and the program
 * page). Display only: progress comes from app.my_materials; the buttons go through the same
 * open link (which checks access every time) and the video action.
 */

// ------------------------------------------------------------------------------ progress

export function ProgressBar({
  progress,
  label,
  size = "md",
  decorative = false,
}: {
  progress: ProgressCount;
  /** Accessible name, e.g. "Basic Life Support progress". */
  label: string;
  size?: "sm" | "md";
  /** Inside a <summary> (a button): plain spans, hidden from screen readers (text says it). */
  decorative?: boolean;
}) {
  const done = progress.total > 0 && progress.completed === progress.total;
  const track = `block w-full overflow-hidden rounded-full bg-[var(--ui-surface-muted)] ring-1 ring-[var(--ui-border)] ring-inset ${size === "sm" ? "h-1.5" : "h-2.5"}`;
  const fill = `block h-full rounded-full transition-[width] ${done ? "bg-emerald-500" : "bg-brand-600 dark:bg-brand-400"}`;
  if (decorative) {
    return (
      <span aria-hidden="true" className={track}>
        <span className={fill} style={{ width: `${progress.percent}%` }} />
      </span>
    );
  }
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={progress.percent}
      aria-valuetext={`${progress.percent}% - ${progress.completed} of ${progress.total} completed`}
      className={track}
    >
      <div className={fill} style={{ width: `${progress.percent}%` }} />
    </div>
  );
}

/** "60%" with a tick when everything is done. */
export function PercentText({ progress }: { progress: ProgressCount }) {
  const done = progress.total > 0 && progress.completed === progress.total;
  return (
    <span
      className={`font-semibold tabular-nums ${done ? "text-emerald-700 dark:text-emerald-400" : "text-[var(--ui-text)]"}`}
    >
      {done && <span aria-hidden="true">✓ </span>}
      {progress.percent}%
    </span>
  );
}

const STATE_TEXT: Record<MaterialState, string> = {
  completed: "Completed",
  started: "Started",
  not_started: "Not started",
};

/** Round marker: a tick when completed, otherwise the material's number in the course. */
function StateMarker({ state, number }: { state: MaterialState; number: number }) {
  if (state === "completed") {
    return (
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white"
      >
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth={2.2}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-4"
        >
          <path d="m3.5 8.5 3 3 6-7" />
        </svg>
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold tabular-nums ring-2 ring-inset ${
        state === "started"
          ? "bg-amber-50 text-amber-800 ring-amber-400 dark:bg-amber-500/10 dark:text-amber-300"
          : "bg-[var(--ui-surface)] text-[var(--ui-text-muted)] ring-[var(--ui-border)]"
      }`}
    >
      {number}
    </span>
  );
}

function StateLabel({ state, video }: { state: MaterialState; video: boolean }) {
  const tone =
    state === "completed"
      ? "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:ring-emerald-500/30"
      : state === "started"
        ? "bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:ring-amber-500/30"
        : "bg-[var(--ui-surface-muted)] text-[var(--ui-text-muted)] ring-[var(--ui-border)]";
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ${tone}`}
    >
      {state === "started"
        ? video
          ? "Started - not finished"
          : "Opened - not marked done"
        : STATE_TEXT[state]}
    </span>
  );
}

// ------------------------------------------------------------------------------- files

const FILE_TAGS: Record<FileKind, string> = {
  pdf: "PDF",
  docx: "DOC",
  xlsx: "XLS",
  pptx: "PPT",
  png: "PNG",
  jpeg: "JPG",
  mp4: "VIDEO",
};

function TypeTag({ mimeType }: { mimeType: string }) {
  const kind = kindForMimeType(mimeType);
  return (
    <span className="rounded-[0.3rem] bg-[var(--ui-surface-muted)] px-1.5 py-0.5 text-[0.65rem] font-bold tracking-wide text-brand-700 ring-1 ring-[var(--ui-border)] dark:text-brand-300">
      {kind ? FILE_TAGS[kind] : "FILE"}
    </span>
  );
}

// ---------------------------------------------------------------------------- material

export function MaterialItem({
  slug,
  material: m,
  number,
  isNext = false,
}: {
  slug: string;
  material: MyCourseMaterial;
  /** 1-based position inside its course. */
  number: number;
  /** The first material of the program that is not completed yet. */
  isNext?: boolean;
}) {
  const state = materialState(m);
  const video = isVideo(m.mimeType);
  return (
    <li
      id={`material-${m.id}`}
      className={`flex scroll-mt-24 gap-3 px-4 py-4 sm:gap-4 sm:px-5 ${isNext ? "bg-brand-50/70 dark:bg-brand-500/10" : ""}`}
    >
      <StateMarker state={state} number={number} />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <div className="min-w-0">
            <p className="font-medium break-words text-[var(--ui-text)]">
              <span className="sr-only">
                {number}. {STATE_TEXT[state]}:{" "}
              </span>
              {m.title}
              {isNext && (
                <span className="ml-2 inline-flex items-center rounded-full bg-brand-600 px-2 py-0.5 align-middle text-[0.7rem] font-semibold text-white dark:bg-brand-400 dark:text-brand-950">
                  Up next
                </span>
              )}
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ui-text-subtle)]">
              <TypeTag mimeType={m.mimeType} />
              <span>
                {fileTypeLabel(m.mimeType)} · {formatBytes(m.sizeBytes)}
              </span>
            </p>
          </div>
          <span aria-hidden="true" className="shrink-0">
            <StateLabel state={state} video={video} />
          </span>
        </div>
        {m.description && (
          <p className="text-sm break-words text-[var(--ui-text-muted)]">{m.description}</p>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1">
          {video ? (
            <>
              <VideoMaterial
                slug={slug}
                materialId={m.id}
                title={m.title}
                completed={state === "completed"}
                emphasis={isNext}
              />
              <a
                href={`/org/${slug}/materials/${m.id}/open`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Download video: ${m.title} (opens in a new tab)`}
                className="text-sm text-[var(--ui-text-muted)] underline hover:text-[var(--ui-text)]"
              >
                Download
              </a>
            </>
          ) : (
            <>
              <OpenFileButton
                slug={slug}
                materialId={m.id}
                title={m.title}
                completed={state === "completed"}
                emphasis={isNext}
              />
              {state !== "completed" && (
                <MarkFileDoneButton
                  slug={slug}
                  materialId={m.id}
                  title={m.title}
                  opened={state === "started"}
                />
              )}
            </>
          )}
        </div>
      </div>
    </li>
  );
}

// ------------------------------------------------------------------------------ course

export function CourseSection({
  slug,
  course,
  number,
  open,
  nextId = null,
}: {
  slug: string;
  course: CourseGroup;
  /** The program's next material (highlighted), if it is in this course. */
  nextId?: string | null;
  /** 1-based course number in the program. */
  number: number;
  /** Start expanded (the learner's current course). */
  open: boolean;
}) {
  const done = course.progress.completed === course.progress.total;
  let n = 0;
  return (
    <details open={open} className="group ui-card overflow-hidden">
      <summary className="flex cursor-pointer list-none flex-col gap-3 px-4 py-4 hover:bg-[var(--ui-surface-muted)]/50 sm:px-5 [&::-webkit-details-marker]:hidden">
        <span className="flex items-start justify-between gap-3">
          <span className="min-w-0">
            <span className="block text-xs font-medium tracking-wide text-[var(--ui-text-subtle)] uppercase">
              Course {number}
            </span>
            <h3 className="mt-0.5 text-base font-semibold break-words text-[var(--ui-text)] sm:text-lg">
              {course.courseName}
            </h3>
          </span>
          <span className="flex shrink-0 items-center gap-2">
            <span className="text-lg sm:text-xl">
              <PercentText progress={course.progress} />
            </span>
            <svg
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="size-4 text-[var(--ui-text-subtle)] transition-transform group-open:rotate-180"
            >
              <path d="m4 6 4 4 4-4" />
            </svg>
          </span>
        </span>
        <ProgressBar
          progress={course.progress}
          label={`${course.courseName} progress`}
          decorative
        />
        <span className="block text-sm text-[var(--ui-text-muted)]">
          {done
            ? `All ${course.progress.total} materials completed`
            : `${course.progress.completed} of ${course.progress.total} materials completed`}
        </span>
      </summary>
      <div className="border-t border-[var(--ui-border)]">
        {course.sections.map((section) => (
          <div
            key={section.moduleId ?? "course"}
            className="border-t border-[var(--ui-border)] first:border-t-0"
          >
            {section.moduleName && (
              <h4 className="bg-[var(--ui-surface-muted)]/60 px-4 py-2 text-sm font-semibold text-[var(--ui-text)] sm:px-5">
                <span className="text-[var(--ui-text-subtle)]">Module: </span>
                {section.moduleName}
              </h4>
            )}
            <ol className="divide-y divide-[var(--ui-border)]">
              {section.items.map((m) => (
                <MaterialItem
                  key={m.id}
                  slug={slug}
                  material={m}
                  number={++n}
                  isNext={m.id === nextId}
                />
              ))}
            </ol>
          </div>
        ))}
      </div>
    </details>
  );
}

// -------------------------------------------------------------------------- next item

/** The first material (in order) that is not completed yet. */
export function nextMaterial(items: MyCourseMaterial[]): MyCourseMaterial | null {
  return items.find((m) => m.completedAt === null) ?? null;
}

export function HowCompletionWorks({ slug }: { slug: string }) {
  return (
    <div className="rounded-card border border-[var(--ui-border)] bg-[var(--ui-surface-muted)]/50 px-4 py-3 text-sm text-[var(--ui-text-muted)]">
      <p className="font-medium text-[var(--ui-text)]">How completion works</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5">
        <li>
          Files (PDF, Word, Excel, PowerPoint, images): open the file, read it, then press
          &ldquo;Mark as done&rdquo;. Opening alone does not complete it.
        </li>
        <li>Videos are marked completed only when you watch them to the end.</li>
        <li>
          This shows your own study progress. Your certificate still depends on the requirements on{" "}
          <Link href={`/org/${slug}/my-progress`} className="underline hover:text-[var(--ui-text)]">
            My progress
          </Link>
          .
        </li>
      </ul>
    </div>
  );
}
