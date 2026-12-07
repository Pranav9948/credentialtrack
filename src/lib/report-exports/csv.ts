import { EXPORT_LIMITS } from "./model";
import { ExportBuildError } from "./worker";

/**
 * CSV files for report exports (Stage 12.5, design §19). Pure - no database, no Next.js.
 *
 * - UTF-8 with a byte-order mark (BOM), so Excel opens accented names correctly.
 * - `\r\n` line endings; a cell is quoted when it contains a comma, a quote, `\r` or `\n`, and
 *   quotes inside are doubled (RFC 4180).
 * - FORMULA-INJECTION protection: a TEXT cell that begins with `=`, `+`, `-`, `@`, a tab or a
 *   carriage return is prefixed with `'`, so a spreadsheet shows it as text and never runs it
 *   (a learner could otherwise name themselves `=HYPERLINK(...)`). Numbers are written by this
 *   code from JavaScript numbers (e.g. `-3`) and are never treated as text.
 * - LIMITS are checked WHILE the file is built (design §10): adding a row beyond the maximum row
 *   count or beyond the format's byte limit stops at once with `too_many_rows` / `too_large` -
 *   the file is never truncated.
 */

export const CSV_BOM = "﻿";
export const CSV_CONTENT_TYPE = "text/csv; charset=utf-8";

export type CsvValue = string | number | boolean | Date | null | undefined;

/** First characters a spreadsheet may treat as the start of a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** One cell (pure; exported for tests). */
export function csvCell(value: CsvValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("CSV: invalid number");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error("CSV: invalid date");
    return value.toISOString();
  }
  let text = String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One line: cells joined by commas, ending in `\r\n` (pure; exported for tests). */
export function csvLine(values: readonly CsvValue[]): string {
  return values.map(csvCell).join(",") + "\r\n";
}

const encoder = new TextEncoder();

/**
 * Builds one CSV file: the BOM and the heading line first, then data rows. Counts rows and UTF-8
 * bytes as it goes and throws `ExportBuildError` the moment a limit would be exceeded.
 */
export class CsvBuilder {
  private readonly chunks: Uint8Array[] = [];
  private byteCount = 0;
  private rows = 0;

  constructor(
    headings: readonly string[],
    private readonly limits: { maxRows: number; maxBytes: number } = {
      maxRows: EXPORT_LIMITS.backgroundMaxRows,
      maxBytes: EXPORT_LIMITS.maxBytes.csv,
    },
  ) {
    this.append(CSV_BOM + csvLine(headings));
  }

  private append(text: string) {
    const bytes = encoder.encode(text);
    if (this.byteCount + bytes.length > this.limits.maxBytes)
      throw new ExportBuildError("too_large");
    this.chunks.push(bytes);
    this.byteCount += bytes.length;
  }

  /** Adds one data row (the number of cells must match the headings - the caller's columns). */
  addRow(values: readonly CsvValue[]): void {
    if (this.rows + 1 > this.limits.maxRows) throw new ExportBuildError("too_many_rows");
    this.append(csvLine(values));
    this.rows++;
  }

  get rowCount(): number {
    return this.rows;
  }

  get size(): number {
    return this.byteCount;
  }

  /** The whole file. */
  toBytes(): Uint8Array {
    const out = new Uint8Array(this.byteCount);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
}
