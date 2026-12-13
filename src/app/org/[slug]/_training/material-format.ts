import { FILE_TYPES, VIDEO_MIME_TYPES, kindForMimeType } from "@/lib/file-rules";
import type { MaterialStatus } from "@/server/db/schema";

/** Display helpers for learning materials (Stage 9.6). Shared by server and client components. */

/** 1536 -> "1.5 KB" (binary units, like the file limits). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "application/pdf" -> "PDF". */
export function fileTypeLabel(mimeType: string): string {
  const kind = kindForMimeType(mimeType);
  return kind ? FILE_TYPES[kind].label : "File";
}

/** Can this material be played in the page (an MP4 video)? */
export function isVideoMaterial(mimeType: string): boolean {
  return VIDEO_MIME_TYPES.includes(mimeType);
}

export const STATUS_LABELS: Record<MaterialStatus, string> = {
  pending_upload: "waiting for upload",
  processing: "being checked",
  available: "available",
  rejected: "rejected",
  archived: "archived",
};

/** Plain-language reasons for the database's rejection codes (unknown codes: generic). */
const REJECTION_MESSAGES: Record<string, string> = {
  "signature-mismatch": "The file's content does not match its type.",
  "size-mismatch": "The uploaded file was not the expected size.",
  "type-mismatch": "The uploaded file had the wrong type.",
  "upload-expired": "The upload took too long. Please add the file again.",
  "missing-file": "No file arrived. Please add the file again.",
  abandoned: "The upload was not finished in time.",
  malformed: "The file is damaged or incomplete.",
  "macros-not-allowed": "Office files with macros are not allowed.",
  encrypted: "Encrypted files are not allowed.",
  "too-large": "The file is too large.",
  empty: "The file is empty.",
  "unsupported-type": "This file type is not allowed.",
  "verification-mismatch": "The file could not be verified. Please add it again.",
  "missing-metadata": "The file could not be verified. Please add it again.",
  "processing-failed": "The file could not be checked. Please add it again.",
};

export function rejectionMessage(reason: string | null): string {
  return (reason && REJECTION_MESSAGES[reason]) ?? "The file could not be accepted.";
}

/** Can this person open the file now? (The open route decides again; this only hides links.) */
export function canOpen(status: MaterialStatus, isStaff: boolean): boolean {
  return status === "available" || (isStaff && status === "archived");
}

/** For the file picker. */
export const ACCEPT_ATTRIBUTE = Object.values(FILE_TYPES)
  .flatMap((t) => [t.mimeType, ...t.extensions.map((e) => `.${e}`)])
  .join(",");
