"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { MaterialFilePreview, type PreviewStatus } from "./material-file-preview";
import { ACCEPT_ATTRIBUTE } from "./material-format";
import {
  browserUploadDeps,
  uploadMaterial,
  type UploadState,
  type UploadTarget,
} from "./material-upload";
const inputClass = "ui-input font-normal";

/**
 * Add a material to a course, or replace one (Stage 9.6). The work is done by uploadMaterial
 * (material-upload.ts) through the 9.4 API: the file goes straight to storage with a short-lived
 * form, then the server verifies it. Nothing about storage (keys, form fields, links) is shown.
 *
 * Before uploading, the chosen file is previewed in the browser (MaterialFilePreview) and the
 * person confirms it is the right file; only then the upload button is enabled.
 */
const PHASE_TEXT: Record<UploadState["phase"], string> = {
  checking: "Checking the file…",
  creating: "Preparing the upload…",
  uploading: "Uploading…",
  verifying: "Checking the uploaded file…",
  done: "",
  failed: "",
};

export function MaterialUploader({
  slug,
  mode,
}: {
  slug: string;
  mode:
    | { kind: "create"; courseId: string; modules: { id: string; name: string }[] }
    | { kind: "replace"; materialId: string; currentTitle: string };
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<UploadState | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<PreviewStatus>({ state: "checking" });
  const [confirmed, setConfirmed] = useState(false);
  const [fileVersion, setFileVersion] = useState(0);
  const busy = state !== null && state.phase !== "done" && state.phase !== "failed";
  const canUpload = !busy && file !== null && preview.state === "ready" && confirmed;

  function chooseFile(next: File | null) {
    setFile(next);
    setFileVersion((v) => v + 1);
    setConfirmed(false);
    setPreview({ state: "checking" });
    if (state?.phase === "failed" || state?.phase === "done") setState(null);
  }
  function clearFile() {
    if (fileInputRef.current) fileInputRef.current.value = "";
    chooseFile(null);
  }

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    const file = fd.get("file");
    if (!(file instanceof File) || (file.size === 0 && file.name === "")) {
      setState({
        phase: "failed",
        progress: 0,
        message: "Choose a file.",
        fieldErrors: { file: "Choose a file." },
      });
      return;
    }
    const title = String(fd.get("title") ?? "");
    const description = String(fd.get("description") ?? "");
    const target: UploadTarget =
      mode.kind === "create"
        ? {
            kind: "create",
            courseId: mode.courseId,
            moduleId: String(fd.get("moduleId") ?? "") || null,
            title,
            description,
          }
        : { kind: "replace", materialId: mode.materialId, title, description };
    const result = await uploadMaterial(slug, target, file, setState, browserUploadDeps);
    if (result.phase === "done") {
      formRef.current?.reset();
      setFile(null);
      setConfirmed(false);
      router.refresh();
    } else if (result.materialId) {
      router.refresh(); // show the pending/rejected record in the list
    }
  }

  const errors = state?.fieldErrors ?? {};
  return (
    <form ref={formRef} onSubmit={onSubmit} className="flex flex-col gap-4 text-sm">
      <label className="flex flex-col gap-1.5">
        <span className="font-medium text-[var(--ui-text)]">File</span>
        <input
          ref={fileInputRef}
          type="file"
          name="file"
          required
          accept={ACCEPT_ATTRIBUTE}
          disabled={busy}
          onChange={(e) => chooseFile(e.currentTarget.files?.[0] ?? null)}
          className="text-sm text-[var(--ui-text-muted)] file:mr-3 file:cursor-pointer file:rounded-control file:border file:border-[var(--ui-border)] file:bg-[var(--ui-surface)] file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-[var(--ui-text)] hover:file:bg-[var(--ui-surface-muted)]"
        />
        <span className="text-xs text-[var(--ui-text-subtle)]">
          PDF, Word, Excel or PowerPoint up to 25 MB; PNG or JPEG up to 10 MB; MP4 video up to 200
          MB.
        </span>
        {errors.file && <span className="text-red-700 dark:text-red-300">{errors.file}</span>}
      </label>
      {file && (
        <div className="flex flex-col gap-2">
          <MaterialFilePreview key={fileVersion} file={file} onStatus={setPreview} />
          <div className="flex flex-wrap items-center justify-between gap-3">
            {preview.state === "ready" ? (
              <label className="flex items-center gap-2 text-[var(--ui-text)]">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={busy}
                  onChange={(e) => setConfirmed(e.currentTarget.checked)}
                />
                <span>I have checked the preview. This is the right file.</span>
              </label>
            ) : (
              <span />
            )}
            <button
              type="button"
              onClick={clearFile}
              disabled={busy}
              className="text-sm text-[var(--ui-text-subtle)] underline disabled:opacity-50"
            >
              Choose a different file
            </button>
          </div>
        </div>
      )}
      <label className="flex flex-col gap-1.5">
        <span className="font-medium text-[var(--ui-text)]">
          Title
          {mode.kind === "replace" && (
            <span className="text-[var(--ui-text-subtle)]"> (optional)</span>
          )}
        </span>
        <input
          name="title"
          required={mode.kind === "create"}
          maxLength={200}
          placeholder={mode.kind === "replace" ? mode.currentTitle : undefined}
          disabled={busy}
          className={inputClass}
        />
        {errors.title && <span className="text-red-700 dark:text-red-300">{errors.title}</span>}
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="font-medium text-[var(--ui-text)]">
          Description <span className="text-[var(--ui-text-subtle)]">(optional)</span>
        </span>
        <textarea
          name="description"
          maxLength={2000}
          rows={2}
          disabled={busy}
          className={inputClass}
        />
        {errors.description && (
          <span className="text-red-700 dark:text-red-300">{errors.description}</span>
        )}
      </label>
      {mode.kind === "create" && mode.modules.length > 0 && (
        <label className="flex flex-col gap-1.5">
          <span className="font-medium text-[var(--ui-text)]">
            Module <span className="text-[var(--ui-text-subtle)]">(optional)</span>
          </span>
          <select name="moduleId" disabled={busy} className={inputClass} defaultValue="">
            <option value="">Whole course</option>
            {mode.modules.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          {errors.moduleId && (
            <span className="text-red-700 dark:text-red-300">{errors.moduleId}</span>
          )}
        </label>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={!canUpload}
          title={
            canUpload || busy
              ? undefined
              : file
                ? "Check the preview and tick the box first"
                : "Choose a file first"
          }
          className="ui-btn ui-btn-primary min-h-10 text-sm disabled:cursor-not-allowed disabled:opacity-60"
        >
          {mode.kind === "create" ? "Upload material" : "Upload new version"}
        </button>
        {!busy && file && preview.state === "ready" && !confirmed && (
          <span className="text-xs text-[var(--ui-text-subtle)]">
            Tick the box above to upload.
          </span>
        )}
        {busy && state && (
          <span role="status" className="text-[var(--ui-text-muted)]">
            {PHASE_TEXT[state.phase]}
            {state.phase === "uploading" && ` ${Math.round(state.progress * 100)}%`}
          </span>
        )}
      </div>
      {state?.phase === "uploading" && (
        <progress
          value={state.progress}
          max={1}
          className="h-2 w-full accent-brand-600"
          aria-label="Upload progress"
        />
      )}
      {state?.phase === "done" && (
        <p role="status" className="text-emerald-700 dark:text-emerald-300">
          {state.message}
        </p>
      )}
      {state?.phase === "failed" && (
        <p role="alert" className="text-red-700 dark:text-red-300">
          {state.message}
        </p>
      )}
      {mode.kind === "replace" && (
        <p className="text-xs text-[var(--ui-text-subtle)]">
          The current version stays available to learners until the new file has been checked.
        </p>
      )}
    </form>
  );
}
