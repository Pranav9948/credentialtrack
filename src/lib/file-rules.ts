/**
 * File rules for learning materials (Stage 9.1).
 *
 * ONE place that decides which files CredentialTrack accepts. Pure TypeScript on Uint8Array /
 * DataView: no Node.js, Next.js or AWS imports, so the same code runs in the app server and in
 * the asynchronous file-processing Lambda (Stage 9.7).
 *
 * Nothing the browser says is trusted: the declared MIME type and file name are only a first
 * filter (checkDeclaredFile); the bytes themselves decide (validateFileContent / matchesHead).
 *
 * Accepted: PDF, DOCX, XLSX, PPTX (25 MB) and PNG, JPEG (10 MB). Everything else - HTML, SVG,
 * scripts, executables, archives (a plain ZIP is not an Office file), video, ... - is rejected.
 * Sizes are binary megabytes (1 MB = 1024 * 1024 bytes).
 */

export const MB = 1024 * 1024;

interface FileTypeRule {
  /** The one MIME type stored and served for this kind. */
  readonly mimeType: string;
  /** Accepted file-name extensions (lower case); the first is used for display names. */
  readonly extensions: readonly string[];
  readonly maxBytes: number;
  readonly label: string;
  /** Office Open XML: the part that identifies the document type inside the ZIP container. */
  readonly mainPart?: string;
}

export const FILE_TYPES = {
  pdf: { mimeType: "application/pdf", extensions: ["pdf"], maxBytes: 25 * MB, label: "PDF" },
  docx: {
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    extensions: ["docx"],
    maxBytes: 25 * MB,
    label: "Word document",
    mainPart: "word/document.xml",
  },
  xlsx: {
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    extensions: ["xlsx"],
    maxBytes: 25 * MB,
    label: "Excel workbook",
    mainPart: "xl/workbook.xml",
  },
  pptx: {
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    extensions: ["pptx"],
    maxBytes: 25 * MB,
    label: "PowerPoint presentation",
    mainPart: "ppt/presentation.xml",
  },
  png: { mimeType: "image/png", extensions: ["png"], maxBytes: 10 * MB, label: "PNG image" },
  jpeg: {
    mimeType: "image/jpeg",
    extensions: ["jpg", "jpeg"],
    maxBytes: 10 * MB,
    label: "JPEG image",
  },
} as const satisfies Record<string, FileTypeRule>;

export type FileKind = keyof typeof FILE_TYPES;
export const FILE_KINDS = Object.keys(FILE_TYPES) as FileKind[];
export const ALLOWED_MIME_TYPES: readonly string[] = FILE_KINDS.map((k) => FILE_TYPES[k].mimeType);
/** The largest file accepted at all. */
export const MAX_FILE_BYTES = Math.max(...FILE_KINDS.map((k) => FILE_TYPES[k].maxBytes));
/** Bytes needed by matchesHead (the "file signature" at the start). */
export const HEAD_BYTES = 16;

const OFFICE_KINDS: readonly FileKind[] = ["docx", "xlsx", "pptx"];
export const isOfficeKind = (kind: FileKind) => OFFICE_KINDS.includes(kind);

export type FileProblem =
  | "empty"
  | "too-large"
  | "unsupported-type"
  | "extension-mismatch"
  | "signature-mismatch"
  | "malformed"
  | "macros-not-allowed"
  | "encrypted";

export type FileCheck = { ok: true; kind: FileKind } | { ok: false; problem: FileProblem };

/** "image/JPEG; charset=x" -> "image/jpeg". */
const normalizeMime = (mime: string) => mime.split(";")[0].trim().toLowerCase();

/** The kind for an accepted MIME type, or null. */
export function kindForMimeType(mimeType: string): FileKind | null {
  const mime = normalizeMime(mimeType);
  return FILE_KINDS.find((k) => FILE_TYPES[k].mimeType === mime) ?? null;
}

/** Lower-case extension of the LAST path segment ("a/b.tar.GZ" -> "gz"), or "". */
function extensionOf(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/**
 * First filter, BEFORE any upload (browser-declared values - never enough on their own): the
 * MIME type must be accepted, the extension must match it, the size must fit the kind's limit.
 */
export function checkDeclaredFile(input: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}): FileCheck {
  const kind = kindForMimeType(input.mimeType);
  if (!kind) return { ok: false, problem: "unsupported-type" };
  if (!(FILE_TYPES[kind].extensions as readonly string[]).includes(extensionOf(input.fileName))) {
    return { ok: false, problem: "extension-mismatch" };
  }
  return checkSize(kind, input.sizeBytes);
}

function checkSize(kind: FileKind, sizeBytes: number): FileCheck {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) return { ok: false, problem: "empty" };
  if (sizeBytes > FILE_TYPES[kind].maxBytes) return { ok: false, problem: "too-large" };
  return { ok: true, kind };
}

// ----------------------------------------------------------------------- signatures

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((b, i) => bytes[offset + i] === b);
}

/** Last index of `needle` within the final `window` bytes, or -1. */
function lastIndexIn(bytes: Uint8Array, needle: readonly number[], window: number): number {
  const from = Math.max(0, bytes.length - window);
  for (let i = bytes.length - needle.length; i >= from; i--) {
    if (needle.every((b, j) => bytes[i + j] === b)) return i;
  }
  return -1;
}

/**
 * Quick check on the first HEAD_BYTES bytes (e.g. right after an upload, before the full check):
 * do they look like the expected kind? Office files only show "a ZIP" here.
 */
export function matchesHead(head: Uint8Array, kind: FileKind): boolean {
  switch (kind) {
    case "pdf":
      return startsWith(head, ascii("%PDF-"));
    case "png":
      return startsWith(head, PNG_SIGNATURE) && startsWith(head, ascii("IHDR"), 12);
    case "jpeg":
      return startsWith(head, [0xff, 0xd8, 0xff]);
    default:
      return startsWith(head, [0x50, 0x4b, 0x03, 0x04]); // ZIP local file header
  }
}

/**
 * The full check on the WHOLE file: size, signature and structure for the expected kind.
 * `expected` comes from the declared MIME type; the bytes must prove it.
 */
export function validateFileContent(bytes: Uint8Array, expected: FileKind): FileCheck {
  const size = checkSize(expected, bytes.length);
  if (!size.ok) return size;
  if (!matchesHead(bytes, expected)) return { ok: false, problem: "signature-mismatch" };
  switch (expected) {
    case "pdf":
      // A complete PDF ends with %%EOF (allowing trailing whitespace/garbage within 1 KB).
      return lastIndexIn(bytes, ascii("%%EOF"), 1024) >= 0
        ? { ok: true, kind: expected }
        : { ok: false, problem: "malformed" };
    case "png":
      return lastIndexIn(bytes, ascii("IEND"), 64) >= 0
        ? { ok: true, kind: expected }
        : { ok: false, problem: "malformed" };
    case "jpeg":
      return lastIndexIn(bytes, [0xff, 0xd9], 1024) >= 0
        ? { ok: true, kind: expected }
        : { ok: false, problem: "malformed" };
    default:
      return checkOfficeFile(bytes, expected);
  }
}

// ------------------------------------------------------------ Office Open XML (ZIP)

const MAX_ZIP_ENTRIES = 10_000;

/**
 * Lists the entry names of a ZIP file from its central directory (read only: nothing is
 * extracted or decompressed). null = not a well-formed, plain (non-ZIP64) ZIP.
 */
export function listZipEntries(
  bytes: Uint8Array,
): { names: string[]; encrypted: boolean; unsafeNames: boolean } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: 22 bytes + comment (max 65535), searched from the end.
  const eocd = lastIndexIn(bytes, [0x50, 0x4b, 0x05, 0x06], 22 + 0xffff);
  if (eocd < 0 || eocd + 22 > bytes.length) return null;
  const total = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  // ZIP64 markers or a directory outside the file: not accepted.
  if (total === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) return null;
  if (total === 0 || total > MAX_ZIP_ENTRIES || cdOffset + cdSize > eocd) return null;

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const names: string[] = [];
  let encrypted = false;
  let unsafeNames = false;
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > eocd || view.getUint32(p, true) !== 0x02014b50) return null;
    const flags = view.getUint16(p + 8, true);
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    if (p + 46 + nameLength > eocd) return null;
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLength));
    if (flags & 0x1) encrypted = true;
    if (
      name.startsWith("/") ||
      name.includes("\\") ||
      name.split("/").includes("..") ||
      /[\u0000-\u001f]/.test(name)
    ) {
      unsafeNames = true;
    }
    names.push(name);
    p += 46 + nameLength + extraLength + commentLength;
  }
  return { names, encrypted, unsafeNames };
}

function checkOfficeFile(bytes: Uint8Array, kind: FileKind): FileCheck {
  const zip = listZipEntries(bytes);
  if (!zip || zip.unsafeNames) return { ok: false, problem: "malformed" };
  if (zip.encrypted) return { ok: false, problem: "encrypted" };
  const names = new Set(zip.names);
  // Every OOXML package has [Content_Types].xml; the main part proves WHICH kind it is (a
  // spreadsheet renamed to .docx fails here). A plain ZIP archive has neither.
  if (!names.has("[Content_Types].xml")) return { ok: false, problem: "signature-mismatch" };
  if (!names.has((FILE_TYPES[kind] as FileTypeRule).mainPart ?? "")) {
    return { ok: false, problem: "signature-mismatch" };
  }
  // Macro-enabled documents (.docm/.xlsm/.pptm renamed) carry a VBA project: refused.
  if (zip.names.some((n) => /(^|\/)vbaProject\.bin$/i.test(n))) {
    return { ok: false, problem: "macros-not-allowed" };
  }
  return { ok: true, kind };
}

// --------------------------------------------------------------------- file names

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_BASE_LENGTH = 120;

/**
 * A safe DISPLAY name for a stored file (never used as a storage key or path):
 *   - only the last path segment ("../../etc/passwd" -> "passwd")
 *   - no control or bidirectional-override characters (no "exe.pdf" spoofing), no
 *     <>:"/\|?* characters, collapsed whitespace, no leading/trailing dots or spaces
 *   - at most 120 characters before the extension; Windows device names are prefixed
 *   - always ends with the extension of the REAL kind (the browser's extension is dropped)
 */
export function cleanFileName(fileName: string, kind: FileKind): string {
  const lastSegment = fileName.split(/[\\/]/).pop() ?? "";
  let base = lastSegment
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const dot = base.lastIndexOf(".");
  if (dot > 0) base = base.slice(0, dot);
  base = base.replace(/^[.\s]+|[.\s]+$/g, "");
  base = Array.from(base).slice(0, MAX_BASE_LENGTH).join("").trim();
  if (!base) base = "file";
  if (WINDOWS_RESERVED.test(base)) base = `_${base}`;
  return `${base}.${FILE_TYPES[kind].extensions[0]}`;
}

/**
 * The kind for a file NAME's extension (e.g. browsers often send an empty MIME type for .docx).
 * Only a first guess for the browser's pre-check; the server always checks the bytes.
 */
export function kindForFileName(fileName: string): FileKind | null {
  const ext = extensionOf(fileName);
  return (
    FILE_KINDS.find((k) => (FILE_TYPES[k].extensions as readonly string[]).includes(ext)) ?? null
  );
}
