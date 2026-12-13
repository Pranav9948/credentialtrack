import { describe, expect, it } from "vitest";
import {
  ALLOWED_MIME_TYPES,
  FILE_TYPES,
  HEAD_BYTES,
  MB,
  checkDeclaredFile,
  cleanFileName,
  kindForMimeType,
  listZipEntries,
  matchesHead,
  mp4Structure,
  validateFileContent,
  type FileKind,
} from "@/lib/file-rules";

/**
 * Stage 9.1: which files are accepted. Real (tiny) files are built in memory - including real
 * ZIP containers - so the checks run on actual bytes, not on names or MIME types.
 */
const enc = new TextEncoder();
const bytes = (...parts: (string | number[] | Uint8Array)[]) => {
  const chunks = parts.map((p) =>
    typeof p === "string" ? enc.encode(p) : p instanceof Uint8Array ? p : Uint8Array.from(p),
  );
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
};

const PDF = bytes("%PDF-1.7\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const PNG = bytes(
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  [0, 0, 0, 13],
  "IHDR",
  new Uint8Array(17),
  [0, 0, 0, 0],
  "IEND",
  [0xae, 0x42, 0x60, 0x82],
);
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], new Uint8Array(20), [0xff, 0xd9]);

/** A real ZIP (stored, uncompressed entries) with the given entry names. */
function zip(names: string[], options: { encrypt?: string; zip64?: boolean } = {}) {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const name of names) {
    const n = enc.encode(name);
    const data = enc.encode(`<x>${name}</x>`);
    const flags = options.encrypt === name ? 1 : 0;
    const local = new Uint8Array(30 + n.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(6, flags, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, n.length, true);
    local.set(n, 30);
    local.set(data, 30 + n.length);
    const central = new Uint8Array(46 + n.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(8, flags, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, n.length, true);
    cv.setUint32(42, offset, true);
    central.set(n, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cd = bytes(...centrals);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, names.length, true);
  ev.setUint16(10, options.zip64 ? 0xffff : names.length, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, offset, true);
  return bytes(...locals, cd, eocd);
}
const office = (mainPart: string, extra: string[] = []) =>
  zip(["[Content_Types].xml", "_rels/.rels", mainPart, ...extra]);
const DOCX = office("word/document.xml");
const XLSX = office("xl/workbook.xml");
const PPTX = office("ppt/presentation.xml");

/** An MP4 box: 4-byte size + type + body (size 1 = 64-bit "large" size follows). */
const box = (type: string, body: Uint8Array | number = 0, options: { large?: boolean } = {}) => {
  const content = typeof body === "number" ? new Uint8Array(body) : body;
  const header = options.large ? 16 : 8;
  const out = new Uint8Array(header + content.length);
  const view = new DataView(out.buffer);
  if (options.large) {
    view.setUint32(0, 1);
    view.setBigUint64(8, BigInt(out.length));
  } else {
    view.setUint32(0, out.length);
  }
  out.set(enc.encode(type), 4);
  out.set(content, header);
  return out;
};
const ftyp = (brand = "isom") => box("ftyp", bytes(brand, [0, 0, 2, 0], "isomiso2avc1mp41"));
const MP4 = bytes(ftyp(), box("moov", 40), box("free", 8), box("mdat", 100));

const VALID: Record<FileKind, Uint8Array> = {
  pdf: PDF,
  docx: DOCX,
  xlsx: XLSX,
  pptx: PPTX,
  png: PNG,
  jpeg: JPEG,
  mp4: MP4,
};

describe("the rules table", () => {
  it("accepts exactly PDF, DOCX, XLSX, PPTX, PNG, JPEG and MP4 with the agreed limits", () => {
    expect(Object.keys(FILE_TYPES).sort()).toEqual([
      "docx",
      "jpeg",
      "mp4",
      "pdf",
      "png",
      "pptx",
      "xlsx",
    ]);
    expect(FILE_TYPES.mp4.maxBytes).toBe(200 * MB);
    expect(FILE_TYPES.mp4.mimeType).toBe("video/mp4");
    expect(FILE_TYPES.pdf.maxBytes).toBe(25 * MB);
    expect(FILE_TYPES.docx.maxBytes).toBe(25 * MB);
    expect(FILE_TYPES.xlsx.maxBytes).toBe(25 * MB);
    expect(FILE_TYPES.pptx.maxBytes).toBe(25 * MB);
    expect(FILE_TYPES.png.maxBytes).toBe(10 * MB);
    expect(FILE_TYPES.jpeg.maxBytes).toBe(10 * MB);
    expect(ALLOWED_MIME_TYPES).toHaveLength(7);
  });

  it.each([
    "text/html",
    "image/svg+xml",
    "text/javascript",
    "application/javascript",
    "application/x-msdownload",
    "application/x-sh",
    "application/zip",
    "application/x-7z-compressed",
    "application/gzip",
    "video/quicktime",
    "video/webm",
    "video/x-msvideo",
    "application/vnd.ms-word.document.macroEnabled.12",
    "application/msword",
    "image/gif",
    "",
  ])("rejects the MIME type %j", (mime) => {
    expect(kindForMimeType(mime)).toBeNull();
    expect(checkDeclaredFile({ fileName: "x.pdf", mimeType: mime, sizeBytes: 10 })).toEqual({
      ok: false,
      problem: "unsupported-type",
    });
  });

  it("normalizes MIME parameters and case", () => {
    expect(kindForMimeType("Application/PDF; charset=binary")).toBe("pdf");
  });
});

describe("checkDeclaredFile (browser-declared values: a first filter only)", () => {
  it.each<[string, string, FileKind]>([
    ["Guide.PDF", "application/pdf", "pdf"],
    ["notes.docx", FILE_TYPES.docx.mimeType, "docx"],
    ["photo.jpg", "image/jpeg", "jpeg"],
    ["photo.jpeg", "image/jpeg", "jpeg"],
  ])("%s as %s -> %s", (fileName, mimeType, kind) => {
    expect(checkDeclaredFile({ fileName, mimeType, sizeBytes: 1000 })).toEqual({ ok: true, kind });
  });

  it.each([
    ["report.pdf.exe", "application/pdf"],
    ["report", "application/pdf"],
    ["image.png", "application/pdf"],
    ["page.html", "application/pdf"],
  ])("extension must match the type: %s", (fileName, mimeType) => {
    expect(checkDeclaredFile({ fileName, mimeType, sizeBytes: 10 })).toEqual({
      ok: false,
      problem: "extension-mismatch",
    });
  });

  it("enforces the per-type size limit and rejects empty files", () => {
    const pdf = (sizeBytes: number) =>
      checkDeclaredFile({ fileName: "a.pdf", mimeType: "application/pdf", sizeBytes });
    expect(pdf(25 * MB).ok).toBe(true);
    expect(pdf(25 * MB + 1)).toEqual({ ok: false, problem: "too-large" });
    expect(pdf(0)).toEqual({ ok: false, problem: "empty" });
    expect(pdf(-5)).toEqual({ ok: false, problem: "empty" });
    expect(pdf(1.5)).toEqual({ ok: false, problem: "empty" });
    const png = checkDeclaredFile({
      fileName: "a.png",
      mimeType: "image/png",
      sizeBytes: 10 * MB + 1,
    });
    expect(png).toEqual({ ok: false, problem: "too-large" });
  });
});

describe("validateFileContent (the bytes decide)", () => {
  it.each(Object.entries(VALID))("a valid %s passes", (kind, file) => {
    expect(validateFileContent(file, kind as FileKind)).toEqual({ ok: true, kind });
  });

  it("the first HEAD_BYTES bytes are enough for the quick signature check", () => {
    for (const [kind, file] of Object.entries(VALID)) {
      expect(matchesHead(file.subarray(0, HEAD_BYTES), kind as FileKind)).toBe(true);
    }
  });

  it.each<[string, Uint8Array, FileKind]>([
    ["HTML declared as PDF", bytes("<!doctype html><script>alert(1)</script>"), "pdf"],
    ["SVG declared as PNG", bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'), "png"],
    ["JavaScript declared as PDF", bytes("alert(document.cookie)"), "pdf"],
    ["Windows executable declared as PDF", bytes("MZ", new Uint8Array(100)), "pdf"],
    [
      "ELF executable declared as JPEG",
      bytes([0x7f, 0x45, 0x4c, 0x46], new Uint8Array(40)),
      "jpeg",
    ],
    ["a PNG declared as JPEG", PNG, "jpeg"],
    ["a PDF declared as DOCX", PDF, "docx"],
    ["MP4 video declared as PDF", bytes([0, 0, 0, 0x18], "ftypmp42", new Uint8Array(20)), "pdf"],
    ["gzip archive declared as XLSX", bytes([0x1f, 0x8b, 8, 0], new Uint8Array(20)), "xlsx"],
  ])("%s -> signature-mismatch", (_label, file, kind) => {
    expect(validateFileContent(file, kind)).toEqual({ ok: false, problem: "signature-mismatch" });
  });

  it("a plain ZIP archive is not an Office document", () => {
    const plain = zip(["readme.txt", "payload/run.exe"]);
    for (const kind of ["docx", "xlsx", "pptx"] as const) {
      expect(validateFileContent(plain, kind)).toEqual({
        ok: false,
        problem: "signature-mismatch",
      });
    }
  });

  it("an Office file of another kind fails (a spreadsheet renamed to .docx)", () => {
    expect(validateFileContent(XLSX, "docx")).toEqual({ ok: false, problem: "signature-mismatch" });
    expect(validateFileContent(DOCX, "pptx")).toEqual({ ok: false, problem: "signature-mismatch" });
  });

  it("macro-enabled Office files are refused", () => {
    const docm = office("word/document.xml", ["word/vbaProject.bin"]);
    expect(validateFileContent(docm, "docx")).toEqual({
      ok: false,
      problem: "macros-not-allowed",
    });
  });

  it("encrypted ZIP entries, unsafe entry names and ZIP64 are refused", () => {
    expect(
      validateFileContent(
        zip(["[Content_Types].xml", "word/document.xml"], { encrypt: "word/document.xml" }),
        "docx",
      ),
    ).toEqual({ ok: false, problem: "encrypted" });
    expect(validateFileContent(office("word/document.xml", ["../../evil.sh"]), "docx")).toEqual({
      ok: false,
      problem: "malformed",
    });
    expect(validateFileContent(office("word/document.xml", ["C:\\x.txt"]), "docx")).toEqual({
      ok: false,
      problem: "malformed",
    });
    expect(
      validateFileContent(
        zip(["[Content_Types].xml", "word/document.xml"], { zip64: true }),
        "docx",
      ),
    ).toEqual({ ok: false, problem: "malformed" });
  });

  it("truncated or corrupt files are malformed", () => {
    expect(validateFileContent(bytes("%PDF-1.7\nno end"), "pdf")).toEqual({
      ok: false,
      problem: "malformed",
    });
    expect(validateFileContent(PNG.subarray(0, 30), "png")).toEqual({
      ok: false,
      problem: "malformed",
    });
    expect(validateFileContent(bytes([0xff, 0xd8, 0xff], new Uint8Array(10)), "jpeg")).toEqual({
      ok: false,
      problem: "malformed",
    });
    expect(validateFileContent(DOCX.subarray(0, DOCX.length - 10), "docx")).toEqual({
      ok: false,
      problem: "malformed",
    });
    expect(listZipEntries(bytes("PK", new Uint8Array(40)))).toBeNull();
  });

  it("checks the real size, not a declared one", () => {
    expect(validateFileContent(new Uint8Array(0), "pdf")).toEqual({ ok: false, problem: "empty" });
    const big = new Uint8Array(10 * MB + 1);
    big.set(PNG);
    expect(validateFileContent(big, "png")).toEqual({ ok: false, problem: "too-large" });
  });
});

describe("MP4 videos (Stage 13: course videos)", () => {
  const mp4 = (file: Uint8Array) => validateFileContent(file, "mp4");

  it("accepts the declared type and extension, up to 200 MB", () => {
    const video = (fileName: string, sizeBytes: number) =>
      checkDeclaredFile({ fileName, mimeType: "video/mp4", sizeBytes });
    expect(video("lesson.mp4", 200 * MB)).toEqual({ ok: true, kind: "mp4" });
    expect(video("lesson.MP4", 1000)).toEqual({ ok: true, kind: "mp4" });
    expect(video("lesson.mp4", 200 * MB + 1)).toEqual({ ok: false, problem: "too-large" });
    expect(video("lesson.mov", 1000)).toEqual({ ok: false, problem: "extension-mismatch" });
  });

  it("accepts the common MP4 brands and 64-bit box sizes", () => {
    for (const brand of ["isom", "mp42", "avc1", "M4V ", "iso6"]) {
      expect(mp4(bytes(ftyp(brand), box("moov", 8), box("mdat", 8)))).toEqual({
        ok: true,
        kind: "mp4",
      });
    }
    expect(mp4(bytes(ftyp(), box("mdat", 32, { large: true }), box("moov", 8)))).toEqual({
      ok: true,
      kind: "mp4",
    });
  });

  it("accepts a last box that runs to the end of the file (size 0)", () => {
    const last = box("mdat", 20);
    new DataView(last.buffer).setUint32(0, 0);
    expect(mp4(bytes(ftyp(), box("moov", 8), last))).toEqual({ ok: true, kind: "mp4" });
  });

  it.each<[string, Uint8Array, string]>([
    [
      "a QuickTime movie",
      bytes(ftyp("qt  "), box("moov", 8), box("mdat", 8)),
      "signature-mismatch",
    ],
    [
      "an unknown brand (HEIF image)",
      bytes(ftyp("heic"), box("moov", 8), box("mdat", 8)),
      "signature-mismatch",
    ],
    ["no ftyp at the start", bytes(box("moov", 8), ftyp(), box("mdat", 8)), "signature-mismatch"],
    [
      "HTML renamed to .mp4",
      bytes("<!doctype html><script>alert(1)</script>"),
      "signature-mismatch",
    ],
    ["no moov (index)", bytes(ftyp(), box("mdat", 8)), "malformed"],
    ["two moov boxes", bytes(ftyp(), box("moov", 8), box("moov", 8), box("mdat", 8)), "malformed"],
    ["no mdat (media)", bytes(ftyp(), box("moov", 8)), "malformed"],
    ["trailing bytes after the last box", bytes(MP4, [1, 2, 3]), "malformed"],
    ["a cut-off (truncated) file", MP4.subarray(0, MP4.length - 10), "malformed"],
    [
      "a box type that is not text",
      bytes(ftyp(), box("moov", 8), box("\u0000\u0001ab", 8), box("mdat", 8)),
      "malformed",
    ],
  ])("rejects %s", (_name, file, problem) => {
    expect(mp4(file)).toEqual({ ok: false, problem });
  });

  it("rejects a box smaller than its own header", () => {
    const bad = box("moov", 8);
    new DataView(bad.buffer).setUint32(0, 4);
    expect(mp4(bytes(ftyp(), bad, box("mdat", 8)))).toEqual({ ok: false, problem: "malformed" });
  });

  it("stops at 1024 top-level boxes", () => {
    const many = Array.from({ length: 1100 }, () => box("free"));
    expect(mp4(bytes(ftyp(), box("moov", 8), box("mdat", 8), ...many))).toEqual({
      ok: false,
      problem: "malformed",
    });
  });

  it("walks the boxes with small ranged reads (never the whole file)", () => {
    const reads: number[] = [];
    const walk = mp4Structure(MP4.length);
    let step = walk.next();
    while (!step.done) {
      reads.push(step.value);
      step = walk.next(MP4.subarray(step.value, step.value + 16));
    }
    expect(step.value).toEqual({ ok: true, kind: "mp4" });
    expect(reads).toEqual([0, ftyp().length, ftyp().length + 48, ftyp().length + 64]);
  });
});

describe("cleanFileName (display only, never a storage key)", () => {
  it.each<[string, FileKind, string]>([
    ["Course Guide.pdf", "pdf", "Course Guide.pdf"],
    ["../../etc/passwd", "pdf", "passwd.pdf"],
    ["..\\..\\Windows\\win.ini", "pdf", "win.pdf"],
    ["/abs/path/notes.docx", "docx", "notes.docx"],
    ["invoice\u202Efdp.exe", "pdf", "invoicefdp.pdf"],
    ['a<b>c:d|e?f*g".pdf', "pdf", "a_b_c_d_e_f_g_.pdf"],
    ["  ...hidden.  ", "pdf", "hidden.pdf"],
    ["con.pdf", "pdf", "_con.pdf"],
    ["photo.PNG", "jpeg", "photo.jpg"],
    ["", "png", "file.png"],
    ["....", "png", "file.png"],
    ["tab\tand\nnewline.pdf", "pdf", "tabandnewline.pdf"],
    ["many    spaces .pdf", "pdf", "many spaces.pdf"],
  ])("%j -> %j", (input, kind, expected) => {
    expect(cleanFileName(input, kind)).toBe(expected);
  });

  it("limits the length and never returns path separators", () => {
    const name = cleanFileName(`${"x".repeat(500)}.pdf`, "pdf");
    expect(name).toBe(`${"x".repeat(120)}.pdf`);
    for (const input of ["a/b", "a\\b", "../x", "x/..", "./."]) {
      expect(cleanFileName(input, "pdf")).not.toMatch(/[\\/]|^\.\.?$/);
    }
  });
});
