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
 * Accepted: PDF, DOCX, XLSX, PPTX (25 MB), PNG, JPEG (10 MB) and MP4 video (200 MB, decided
 * 2026-12-10). Everything else - HTML, SVG, scripts, executables, archives (a plain ZIP is not an
 * Office file), QuickTime/MOV, WebM, ... - is rejected.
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
  mp4: { mimeType: "video/mp4", extensions: ["mp4"], maxBytes: 200 * MB, label: "MP4 video" },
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
const VIDEO_KINDS: readonly FileKind[] = ["mp4"];
/** Video kinds: checked piece by piece (see mp4Structure) and playable in the page. */
export const isVideoKind = (kind: FileKind) => VIDEO_KINDS.includes(kind);
export const VIDEO_MIME_TYPES: readonly string[] = VIDEO_KINDS.map((k) => FILE_TYPES[k].mimeType);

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
    case "mp4":
      return mp4HeadOk(head);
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
    case "mp4":
      return runMp4Structure(bytes);
    default:
      return checkOfficeFile(bytes, expected);
  }
}

// ------------------------------------------------------------------ MP4 (ISO BMFF)

/**
 * MP4 "major brands" accepted in the ftyp box. QuickTime ("qt  ") is not MP4 and is refused, as
 * is anything unknown (3GP, HEIF images, ...): the file must be a plain MP4 a browser can play.
 */
const MP4_BRANDS: ReadonlySet<string> = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "M4V ",
  "dash",
  "MSNV",
]);
/** A box header: 4-byte size + 4-byte type, + 8-byte size when size is 1. */
export const MP4_BOX_HEADER_BYTES = 16;
/** More top-level boxes than any real MP4 has; stops pathological files early. */
const MAX_MP4_TOP_LEVEL_BOXES = 1024;

const fourCC = (bytes: Uint8Array, offset: number) =>
  String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
const isBoxType = (type: string) => /^[\x20-\x7e]{4}$/.test(type);

function mp4HeadOk(head: Uint8Array): boolean {
  if (head.length < 12 || fourCC(head, 4) !== "ftyp") return false;
  const size = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(0, false);
  return size >= 16 && MP4_BRANDS.has(fourCC(head, 8));
}

/**
 * Walks the TOP-LEVEL boxes of an MP4 file without holding it in memory: it yields the offset of
 * each box header it needs and receives (up to) MP4_BOX_HEADER_BYTES bytes read there. The boxes
 * must start with ftyp, follow each other exactly up to the end of the file (no gaps, overlaps or
 * trailing bytes), have printable four-character types, and include one "moov" (the index) and at
 * least one "mdat" (the media). Drive it with runMp4Structure (bytes in memory) or step by step
 * with ranged reads (the app's check of large files).
 */
export function* mp4Structure(totalBytes: number): Generator<number, FileCheck, Uint8Array> {
  const malformed: FileCheck = { ok: false, problem: "malformed" };
  let offset = 0;
  let moov = 0;
  let mdat = 0;
  for (let count = 0; offset < totalBytes; count++) {
    if (count >= MAX_MP4_TOP_LEVEL_BOXES) return malformed;
    const header = yield offset;
    if (header.length < 8) return malformed;
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    let size = view.getUint32(0, false);
    const type = fourCC(header, 4);
    if (!isBoxType(type)) return malformed;
    if (count === 0 && type !== "ftyp") return { ok: false, problem: "signature-mismatch" };
    let headerSize = 8;
    if (size === 1) {
      if (header.length < 16) return malformed;
      const large = view.getBigUint64(8, false);
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) return malformed;
      size = Number(large);
      headerSize = 16;
    } else if (size === 0) {
      size = totalBytes - offset; // "to the end of the file" - only valid for the last box
    }
    if (size < headerSize || offset + size > totalBytes) return malformed;
    if (type === "moov") moov++;
    if (type === "mdat") mdat++;
    offset += size;
  }
  return moov === 1 && mdat >= 1 ? { ok: true, kind: "mp4" } : malformed;
}

/** mp4Structure over a file held in memory. */
function runMp4Structure(bytes: Uint8Array): FileCheck {
  const walk = mp4Structure(bytes.length);
  let step = walk.next();
  while (!step.done) {
    step = walk.next(bytes.subarray(step.value, step.value + MP4_BOX_HEADER_BYTES));
  }
  return step.value;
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
