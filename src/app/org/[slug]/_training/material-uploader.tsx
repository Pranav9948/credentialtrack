"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { ACCEPT_ATTRIBUTE } from "./material-format";
import {
  browserUploadDeps,
  uploadMaterial,
  type UploadState,
  type UploadTarget,
} from "./material-upload";
import { inputClass } from "./ui-classes";

/**
 * Add a material to a course, or replace one (Stage 9.6). The work is done by uploadMaterial
 * (material-upload.ts) through the 9.4 API: the file goes straight to storage with a short-lived
 * form, then the server verifies it. Nothing about storage (keys, form fields, links) is shown.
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
  const [state, setState] = useState<UploadState | null>(null);
  const busy = state !== null && state.phase !== "done" && state.phase !== "failed";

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
      router.refresh();
    } else if (result.materialId) {
      router.refresh(); // show the pending/rejected record in the list
    }
  }

  const errors = state?.fieldErrors ?? {};
  return (
    <form ref={formRef} onSubmit={onSubmit} className="flex flex-col gap-3 text-sm">
      <label className="flex flex-col gap-1">
        <span className="font-medium">File</span>
        <input
          type="file"
          name="file"
          required
          accept={ACCEPT_ATTRIBUTE}
          disabled={busy}
          className="text-sm"
        />
        <span className="text-xs text-zinc-500">
          PDF, Word, Excel or PowerPoint up to 25 MB; PNG or JPEG up to 10 MB.
        </span>
        {errors.file && <span className="text-red-700">{errors.file}</span>}
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-medium">
          Title{mode.kind === "replace" && <span className="text-zinc-500"> (optional)</span>}
        </span>
        <input
          name="title"
          required={mode.kind === "create"}
          maxLength={200}
          placeholder={mode.kind === "replace" ? mode.currentTitle : undefined}
          disabled={busy}
          className={inputClass}
        />
        {errors.title && <span className="text-red-700">{errors.title}</span>}
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-medium">
          Description <span className="text-zinc-500">(optional)</span>
        </span>
        <textarea
          name="description"
          maxLength={2000}
          rows={2}
          disabled={busy}
          className={inputClass}
        />
        {errors.description && <span className="text-red-700">{errors.description}</span>}
      </label>
      {mode.kind === "create" && mode.modules.length > 0 && (
        <label className="flex flex-col gap-1">
          <span className="font-medium">
            Module <span className="text-zinc-500">(optional)</span>
          </span>
          <select name="moduleId" disabled={busy} className={inputClass} defaultValue="">
            <option value="">Whole course</option>
            {mode.modules.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          {errors.moduleId && <span className="text-red-700">{errors.moduleId}</span>}
        </label>
      )}
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          {mode.kind === "create" ? "Upload material" : "Upload new version"}
        </button>
        {busy && state && (
          <span role="status" className="text-zinc-600 dark:text-zinc-400">
            {PHASE_TEXT[state.phase]}
            {state.phase === "uploading" && ` ${Math.round(state.progress * 100)}%`}
          </span>
        )}
      </div>
      {state?.phase === "uploading" && (
        <progress
          value={state.progress}
          max={1}
          className="h-2 w-full"
          aria-label="Upload progress"
        />
      )}
      {state?.phase === "done" && (
        <p role="status" className="text-green-700">
          {state.message}
        </p>
      )}
      {state?.phase === "failed" && (
        <p role="alert" className="text-red-700">
          {state.message}
        </p>
      )}
      {mode.kind === "replace" && (
        <p className="text-xs text-zinc-500">
          The current version stays available to learners until the new file has been checked.
        </p>
      )}
    </form>
  );
}
