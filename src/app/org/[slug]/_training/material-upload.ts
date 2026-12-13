import { FILE_TYPES, checkDeclaredFile, kindForFileName, kindForMimeType } from "@/lib/file-rules";
import { rejectionMessage } from "./material-format";

/**
 * The browser side of adding or replacing a material (Stage 9.6). No React here, so it can be
 * tested without a browser; MaterialUploader is a thin wrapper. It only uses the 9.4 API:
 *
 *   1. check     the file against the shared rules (size, type, extension) - a courtesy; the
 *                server checks again, and finalize checks the real bytes
 *   2. create    POST .../materials            (or .../materials/{id}/replace)
 *   3. form      POST .../materials/{id}/upload  -> a 10-minute upload form
 *   4. upload    POST the form + file straight to storage, with progress
 *   5. finalize  POST .../materials/{id}/finalize ({} or { replacesMaterialId }), asking again
 *                while the server answers "processing"
 *
 * The upload form (url + fields) is used here and never stored in the state the UI renders.
 * Replacing: the old material stays available until the new file is verified (finalize).
 */

export type UploadPhase = "checking" | "creating" | "uploading" | "verifying" | "done" | "failed";

export interface UploadState {
  phase: UploadPhase;
  /** 0..1 while uploading. */
  progress: number;
  message?: string;
  fieldErrors?: Record<string, string>;
  /** The new material's id (once created). */
  materialId?: string;
}

export interface FileLike {
  name: string;
  type: string;
  size: number;
}

export type UploadTarget =
  | {
      kind: "create";
      courseId: string;
      moduleId: string | null;
      title: string;
      description: string;
    }
  | { kind: "replace"; materialId: string; title: string; description: string };

export interface UploadDeps {
  /** Same-origin JSON request; returns the HTTP status and parsed body (null if none). */
  request(url: string, body: unknown): Promise<{ status: number; body: unknown }>;
  /** Multipart POST of `fields` then the file as "file", reporting progress 0..1. */
  postForm(
    url: string,
    fields: Readonly<Record<string, string>>,
    file: FileLike,
    onProgress: (fraction: number) => void,
  ): Promise<{ ok: boolean; status: number; message?: string }>;
  sleep(ms: number): Promise<void>;
}

/** How long to keep asking while the server says "processing" (20 x 2 s). */
export const FINALIZE_POLL = { attempts: 20, delayMs: 2000 };

type ApiError = { error?: { message?: string; fieldErrors?: Record<string, string> } };
type MaterialBody = { id: string; status: string; rejectionReason: string | null };

const apiMessage = (body: unknown, fallback: string) => {
  const error = (body as ApiError | null)?.error;
  return { message: error?.message ?? fallback, fieldErrors: error?.fieldErrors };
};

/** The MIME type to declare: the browser's if it is an accepted one, else from the extension. */
export function declaredMimeType(file: FileLike): string {
  if (kindForMimeType(file.type)) return file.type;
  const kind = kindForFileName(file.name);
  return kind ? FILE_TYPES[kind].mimeType : file.type || "application/octet-stream";
}

export const PRECHECK_MESSAGES = {
  empty: "The file is empty.",
  "too-large":
    "The file is too large (PDF and Office files up to 25 MB, images up to 10 MB, MP4 videos up to 200 MB).",
  "unsupported-type": "This file type is not allowed. Use PDF, DOCX, XLSX, PPTX, PNG, JPEG or MP4.",
  "extension-mismatch": "The file name does not match the file type.",
} as const;

export async function uploadMaterial(
  slug: string,
  target: UploadTarget,
  file: FileLike,
  onState: (state: UploadState) => void,
  deps: UploadDeps,
): Promise<UploadState> {
  let state: UploadState = { phase: "checking", progress: 0 };
  const set = (next: Partial<UploadState>) => {
    state = { ...state, ...next };
    onState(state);
    return state;
  };
  const fail = (message: string, fieldErrors?: Record<string, string>) =>
    set({ phase: "failed", message, fieldErrors });
  set({});

  // 1. check
  const mimeType = declaredMimeType(file);
  const check = checkDeclaredFile({ fileName: file.name, mimeType, sizeBytes: file.size });
  if (!check.ok) {
    const message =
      PRECHECK_MESSAGES[check.problem as keyof typeof PRECHECK_MESSAGES] ??
      "This file cannot be uploaded.";
    return fail(message, { file: message });
  }
  const base = `/api/v1/orgs/${encodeURIComponent(slug)}/materials`;
  const fileInfo = { name: file.name, type: mimeType, size: file.size };
  const optional = (v: string) => (v.trim() ? v : undefined);

  // 2. create (or start a replacement)
  set({ phase: "creating" });
  const created =
    target.kind === "create"
      ? await deps.request(base, {
          courseId: target.courseId,
          ...(target.moduleId ? { moduleId: target.moduleId } : {}),
          title: target.title,
          ...(optional(target.description) ? { description: target.description } : {}),
          file: fileInfo,
        })
      : await deps.request(`${base}/${target.materialId}/replace`, {
          ...(optional(target.title) ? { title: target.title } : {}),
          ...(optional(target.description) ? { description: target.description } : {}),
          file: fileInfo,
        });
  if (created.status !== 200 && created.status !== 201) {
    const { message, fieldErrors } = apiMessage(created.body, "The material could not be created.");
    return fail(message, fieldErrors);
  }
  const data = (created.body as { data: unknown }).data;
  const material = (
    target.kind === "create" ? data : (data as { material: unknown }).material
  ) as MaterialBody;
  set({ materialId: material.id });

  // 3. upload form
  const started = await deps.request(`${base}/${material.id}/upload`, undefined);
  if (started.status !== 200) {
    return fail(apiMessage(started.body, "The upload could not be started.").message);
  }
  const upload = (
    started.body as { data: { upload: { url: string; fields: Record<string, string> } } }
  ).data.upload;

  // 4. upload straight to storage
  set({ phase: "uploading", progress: 0 });
  const sent = await deps.postForm(upload.url, upload.fields, file, (fraction) =>
    set({ progress: Math.max(0, Math.min(1, fraction)) }),
  );
  if (!sent.ok) {
    return fail(sent.message ?? `The upload failed (${sent.status}). Please try again.`);
  }
  set({ progress: 1 });

  // 5. finalize (the server checks the real file)
  set({ phase: "verifying" });
  const body = target.kind === "replace" ? { replacesMaterialId: target.materialId } : {};
  for (let attempt = 0; attempt < FINALIZE_POLL.attempts; attempt++) {
    const result = await deps.request(`${base}/${material.id}/finalize`, body);
    if (result.status !== 200) {
      return fail(apiMessage(result.body, "The file could not be checked.").message);
    }
    const final = (result.body as { data: MaterialBody }).data;
    if (final.status === "available") {
      return set({
        phase: "done",
        message:
          target.kind === "replace"
            ? "The new version is available. The previous one has been archived."
            : "The material is available.",
      });
    }
    if (final.status === "rejected") return fail(rejectionMessage(final.rejectionReason));
    if (final.status !== "processing") break;
    await deps.sleep(FINALIZE_POLL.delayMs);
  }
  return fail("The file is still being checked. Refresh the page in a moment to see the result.");
}

/** The real browser implementations (fetch for JSON, XMLHttpRequest for upload progress). */
export const browserUploadDeps: UploadDeps = {
  async request(url, body) {
    const response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: response.status, body: parsed };
  },
  postForm(url, fields, file, onProgress) {
    return new Promise((resolve) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      form.append("file", file as unknown as Blob); // the file must be the LAST field (S3 POST rule)
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      };
      xhr.onload = () => {
        const ok = xhr.status >= 200 && xhr.status < 300;
        let message: string | undefined;
        if (!ok) {
          try {
            message = (JSON.parse(xhr.responseText) as ApiError).error?.message;
          } catch {
            message = undefined;
          }
        }
        resolve({ ok, status: xhr.status, message });
      };
      xhr.onerror = () =>
        resolve({
          ok: false,
          status: 0,
          message: "The upload failed. Check your connection and try again.",
        });
      xhr.send(form);
    });
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
