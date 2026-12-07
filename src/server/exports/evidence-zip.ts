import { createHash } from "node:crypto";
import { Zip, ZipDeflate } from "fflate";
import { EXPORT_LIMITS } from "@/lib/report-exports/model";
import { ExportBuildError } from "@/lib/report-exports/worker";

/**
 * The evidence pack ARCHIVE (Stage 12.8, design §10, §18). Pure - no database, no storage, no
 * Next.js - so it is tested on its own. ZIP library: fflate 0.8.3 (MIT, no dependencies).
 *
 *   names    FIXED entry names only, all under "evidence-pack/" (see ENTRY_NAME): no absolute
 *            paths, no "..", no backslashes, no duplicates, no user text in a name.
 *   limits   ≤ 20 files and ≤ 25 MiB of file content (uncompressed) - checked BEFORE zipping;
 *            the archive itself ≤ 25 MiB - counted WHILE zipping: the moment it would be larger,
 *            zipping stops, the partial output is dropped and `too_large` is raised (nothing is
 *            stored; the worker and PostgreSQL check the size again).
 *   hashes   SHA-256 (lower-case hex) of each entry's EXACT bytes - the bytes a reader gets when
 *            extracting the entry (the uncompressed content). manifest.json lists every OTHER
 *            entry; it never lists or hashes itself.
 *   output   deterministic: entries in the order given, every entry dated `mtime`, deflate
 *            level 6, no extra fields or comments.
 */

const MB = 1024 * 1024;

export const EVIDENCE_PACK_LIMITS = {
  maxFiles: 20,
  /** Sum of the files' own sizes (what extracting the archive writes). */
  maxUncompressedBytes: 25 * MB,
  /** The archive (same as EXPORT_LIMITS.maxBytes.zip - also checked by the worker and 0037). */
  maxZipBytes: EXPORT_LIMITS.maxBytes.zip,
} as const;

export type EvidencePackLimits = { [K in keyof typeof EVIDENCE_PACK_LIMITS]: number };

export const ZIP_CONTENT_TYPE = "application/zip";

/** "evidence-pack/<lower-case name>.<pdf|csv|json>" - nothing else may enter the archive. */
export const ENTRY_NAME = /^evidence-pack\/[a-z0-9]+(?:-[a-z0-9]+)*\.(?:pdf|csv|json)$/;

export type PackFileFormat = "pdf" | "csv" | "json";

export interface PackFile {
  name: string;
  format: PackFileFormat;
  bytes: Uint8Array;
}

/** One file as the manifest describes it. */
export interface ManifestFile {
  name: string;
  format: PackFileFormat;
  bytes: number;
  sha256: string;
}

export const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** The manifest's description of `files` (name, format, size, SHA-256 of the exact bytes). */
export function describeFiles(files: readonly PackFile[]): ManifestFile[] {
  return files.map((f) => ({
    name: f.name,
    format: f.format,
    bytes: f.bytes.length,
    sha256: sha256Hex(f.bytes),
  }));
}

/** Names, count and total size (before zipping). Throws ExportBuildError. */
export function checkPackFiles(
  files: readonly PackFile[],
  limits: EvidencePackLimits = EVIDENCE_PACK_LIMITS,
): void {
  if (files.length === 0) throw new ExportBuildError("internal");
  if (files.length > limits.maxFiles) throw new ExportBuildError("too_large");
  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    if (!ENTRY_NAME.test(f.name) || !f.name.endsWith(`.${f.format}`) || seen.has(f.name)) {
      throw new ExportBuildError("internal");
    }
    seen.add(f.name);
    if (!(f.bytes instanceof Uint8Array)) throw new ExportBuildError("internal");
    total += f.bytes.length;
    if (total > limits.maxUncompressedBytes) throw new ExportBuildError("too_large");
  }
}

/**
 * Zips `files` (checked first) into one archive. The output is counted chunk by chunk; going over
 * `limits.maxZipBytes` stops at once (`too_large`), and `signal` stops between entries
 * (`timeout`). On any failure the partial output is discarded - nothing is returned or kept.
 */
export function zipPackFiles(
  files: readonly PackFile[],
  options: { mtime: Date; limits?: EvidencePackLimits; signal?: AbortSignal },
): Uint8Array {
  const limits = options.limits ?? EVIDENCE_PACK_LIMITS;
  checkPackFiles(files, limits);

  let chunks: Uint8Array[] = [];
  let size = 0;
  let failure: unknown = null;
  let done = false;
  const zip = new Zip((error, chunk, final) => {
    if (failure) return;
    if (error) {
      failure = error;
      return;
    }
    size += chunk.length;
    if (size > limits.maxZipBytes) {
      failure = new ExportBuildError("too_large");
      return;
    }
    chunks.push(chunk);
    if (final) done = true;
  });

  const stop = (error: unknown): never => {
    zip.terminate();
    chunks = [];
    throw error instanceof ExportBuildError ? error : new ExportBuildError("internal");
  };

  for (const f of files) {
    if (options.signal?.aborted) stop(new ExportBuildError("timeout"));
    const entry = new ZipDeflate(f.name, { level: 6 });
    entry.mtime = options.mtime;
    zip.add(entry);
    entry.push(f.bytes, true);
    if (failure) stop(failure);
  }
  zip.end();
  if (failure) stop(failure);
  if (!done) stop(new ExportBuildError("internal"));

  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
