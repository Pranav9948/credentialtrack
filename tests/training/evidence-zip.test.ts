import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ExportBuildError } from "@/lib/report-exports/worker";
import {
  ENTRY_NAME,
  EVIDENCE_PACK_LIMITS,
  checkPackFiles,
  describeFiles,
  zipPackFiles,
  type PackFile,
} from "@/server/exports/evidence-zip";
import { readZip } from "../zip-entries";

/**
 * Stage 12.8: the evidence pack archive without a database - fixed entry names only, the file
 * count and uncompressed size checked before zipping, the archive size counted WHILE zipping
 * (stops at once, nothing returned), deterministic output, manifest descriptions (size and
 * SHA-256 of the exact entry bytes) and an archive that standard readers accept (central
 * directory parsed by hand, CRC-32 checked with zlib).
 */

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const mtime = new Date("2026-12-07T10:00:00Z");
const files = (): PackFile[] => [
  { name: "evidence-pack/learner-summary.pdf", format: "pdf", bytes: enc("%PDF-1.7 summary") },
  {
    name: "evidence-pack/approved-training-hours.csv",
    format: "csv",
    bytes: enc("a,b\r\n1,2\r\n"),
  },
  { name: "evidence-pack/manifest.json", format: "json", bytes: enc('{"ok":true}\n') },
];
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ExportBuildError ? e.code : `other:${(e as Error).message}`;
  }
  return "none";
};

describe("zipPackFiles", () => {
  it("produces a valid archive whose entries are exactly the given files", () => {
    const input = files();
    const entries = readZip(zipPackFiles(input, { mtime }));
    expect(entries.map((e) => e.name)).toEqual(input.map((f) => f.name));
    for (const [i, e] of entries.entries()) {
      expect(Buffer.from(e.bytes).equals(Buffer.from(input[i].bytes))).toBe(true);
      expect(e.method).toBe(8); // deflate
    }
  });

  it("is deterministic for the same input", () => {
    const a = zipPackFiles(files(), { mtime });
    const b = zipPackFiles(files(), { mtime });
    expect(sha(a)).toBe(sha(b));
  });

  it("stops while zipping when the archive would exceed the limit (nothing returned)", () => {
    const big: PackFile[] = [
      { name: "evidence-pack/a.csv", format: "csv", bytes: new Uint8Array(randomBytes(40_000)) },
      { name: "evidence-pack/b.csv", format: "csv", bytes: new Uint8Array(randomBytes(40_000)) },
    ];
    const limits = { ...EVIDENCE_PACK_LIMITS, maxZipBytes: 50_000 };
    expect(code(() => zipPackFiles(big, { mtime, limits }))).toBe("too_large");
    // Just under: fine.
    expect(
      code(() => zipPackFiles(big, { mtime, limits: { ...limits, maxZipBytes: 90_000 } })),
    ).toBe("none");
  });

  it("checks the uncompressed total and the file count before zipping", () => {
    const limits = { ...EVIDENCE_PACK_LIMITS, maxUncompressedBytes: 30 };
    expect(code(() => zipPackFiles(files(), { mtime, limits }))).toBe("too_large");
    const many = Array.from({ length: 21 }, (_, i) => ({
      name: `evidence-pack/f${i}.csv`,
      format: "csv" as const,
      bytes: enc("x"),
    }));
    expect(code(() => checkPackFiles(many))).toBe("too_large");
    expect(code(() => checkPackFiles(many.slice(0, 20)))).toBe("none");
  });

  it("stops with timeout when the signal is aborted", () => {
    const controller = new AbortController();
    controller.abort();
    expect(code(() => zipPackFiles(files(), { mtime, signal: controller.signal }))).toBe("timeout");
  });
});

describe("entry names", () => {
  it.each([
    "../evidence-pack/x.csv",
    "/evidence-pack/x.csv",
    "evidence-pack/../x.csv",
    "evidence-pack\\x.csv",
    "evidence-pack/sub/x.csv",
    "evidence-pack/X.csv",
    "evidence-pack/x.exe",
    "evidence-pack/.csv",
    "C:/evidence-pack/x.csv",
    "evidence-pack/x y.csv",
    "x.csv",
  ])("refuses %s", (name) => {
    expect(ENTRY_NAME.test(name)).toBe(false);
    expect(code(() => checkPackFiles([{ name, format: "csv", bytes: enc("x") }]))).toBe("internal");
  });

  it("refuses duplicates and a format that does not match the extension", () => {
    const f = files()[1];
    expect(code(() => checkPackFiles([f, { ...f }]))).toBe("internal");
    expect(code(() => checkPackFiles([{ ...f, format: "pdf" }]))).toBe("internal");
    expect(code(() => checkPackFiles([]))).toBe("internal");
  });
});

describe("describeFiles", () => {
  it("lists name, format, size and the SHA-256 of the exact bytes", () => {
    const input = files();
    expect(describeFiles(input)).toEqual(
      input.map((f) => ({
        name: f.name,
        format: f.format,
        bytes: f.bytes.length,
        sha256: sha(f.bytes),
      })),
    );
    expect(describeFiles(input)[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
