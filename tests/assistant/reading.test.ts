import { strToU8, zipSync } from "fflate";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import { FILE_TYPES } from "@/lib/file-rules";
import { PIECE_CHARACTERS, cleanText, makePieces } from "@/server/assistant/pieces";
import { ReadError, extractText } from "@/server/assistant/extract";
import { readPieces } from "@/server/assistant/isolated";
import { materialFileReader } from "@/server/assistant/material-file";
import {
  PURGE_BATCH,
  PURGE_BUDGET_MS,
  runReader,
  type ReadJob,
  type ReaderStore,
} from "@/server/assistant/reader";

/** Stage 14.3: reading approved files, without a database. Every file is made here. */
const PDF = FILE_TYPES.pdf.mimeType;
const DOCX = FILE_TYPES.docx.mimeType;
const PPTX = FILE_TYPES.pptx.mimeType;

async function pdf(pages: string[]) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) doc.addPage().drawText(text, { x: 40, y: 700, size: 11, font });
  return doc.save();
}
/** Every real Office file has this part. */
const TYPES = { "[Content_Types].xml": strToU8("<Types></Types>") };
const docx = (body: string) =>
  zipSync({
    ...TYPES,
    "word/document.xml": strToU8(`<w:document><w:body>${body}</w:body></w:document>`),
  });
const p = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const slide = (...texts: string[]) =>
  strToU8(`<p:sld>${texts.map((t) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`).join("")}</p:sld>`);
const pptx = () =>
  zipSync({
    ...TYPES,
    // Shown order: slide2.xml first.
    "ppt/presentation.xml": strToU8(
      '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId7"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>',
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(
      '<Relationships><Relationship Id="rId3" Type="x" Target="slides/slide1.xml"/><Relationship Id="rId7" Target="/ppt/slides/slide2.xml"/></Relationships>',
    ),
    "ppt/slides/slide1.xml": slide("Dry your hands with a paper towel."),
    "ppt/slides/slide2.xml": slide("Hand hygiene", "Wash for 20 seconds."),
    "ppt/notesSlides/notesSlide1.xml": slide("Private remark of the speaker"),
  });
const problem = (code: string) => ({ name: "ReadError", code });

describe("reading the text", () => {
  it("reads a PDF page by page", async () => {
    const file = await pdf(["Wash your hands\nfor 20 seconds.", "Then dry them well."]);
    expect(await extractText(file, PDF)).toEqual([
      { page: 1, text: "Wash your hands\nfor 20 seconds." },
      { page: 2, text: "Then dry them well." },
    ]);
  });
  it("reads Word paragraphs and entities, and leaves deleted and doubled text out", async () => {
    const [section] = await extractText(
      docx(
        p("Gloves &amp; aprons &#8211; always &lt;clean&gt;") +
          "<w:p><w:r><w:t>First</w:t><w:tab/><w:t>second</w:t><w:br/><w:t>third</w:t></w:r></w:p>" +
          "<w:p><w:del><w:r><w:delText>old secret</w:delText></w:r></w:del></w:p>" +
          "<mc:AlternateContent><mc:Choice><w:p><w:r><w:t>In a box</w:t></w:r></w:p></mc:Choice>" +
          "<mc:Fallback><w:p><w:r><w:t>In a box</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>",
      ),
      DOCX,
    );
    expect(section).toEqual({
      page: null,
      text: "Gloves & aprons – always <clean>\nFirst second\nthird\n\nIn a box\n",
    });
  });
  it("reads slides in the order people see, without speaker notes", async () => {
    expect(await extractText(pptx(), PPTX)).toEqual([
      { page: 1, text: "Hand hygiene\nWash for 20 seconds.\n" },
      { page: 2, text: "Dry your hands with a paper towel.\n" },
    ]);
  });

  it("ends in a clear state for files it cannot read", async () => {
    const text = strToU8("Enough letters to count as a text.");
    const cases: [Uint8Array, string, string][] = [
      [new Uint8Array(0), PDF, "broken_file"],
      [strToU8("%PDF-1.7 broken"), PDF, "broken_file"],
      [strToU8("not a zip"), DOCX, "broken_file"],
      [zipSync({ "a.txt": text }), DOCX, "broken_file"],
      [zipSync({ ...TYPES, "ppt/presentation.xml": strToU8("<x></x>") }), PPTX, "broken_file"],
      [text, "image/png", "broken_file"],
      [await pdf(["", ""]), PDF, "no_text"],
      [docx(p("- 1 -")), DOCX, "no_text"],
    ];
    for (const [bytes, type, code] of cases) {
      await expect(extractText(bytes, type)).rejects.toMatchObject(problem(code));
    }
  });
  it("refuses other kinds, whatever their name says", async () => {
    const good = docx(p("Wash your hands for 20 seconds."));
    const macros = zipSync({
      ...TYPES,
      "word/document.xml": strToU8(
        `<w:document>${p("Enough letters for a text here.")}</w:document>`,
      ),
      "word/vbaProject.bin": new Uint8Array(4),
    });
    const cases: [Uint8Array, string][] = [
      [good, PDF],
      [good, PPTX],
      [await pdf(["Wash your hands for 20 seconds."]), DOCX],
      [macros, DOCX],
      [good, FILE_TYPES.xlsx.mimeType],
      [good, FILE_TYPES.mp4.mimeType],
      [good, "text/html"],
      [good, ""],
    ];
    for (const [bytes, type] of cases) {
      await expect(extractText(bytes, type), type).rejects.toMatchObject(problem("broken_file"));
    }
  });
  it("takes a file of exactly the largest size, and not one byte more", async () => {
    // Spaces after the end of a PDF are allowed, so the size can be chosen freely.
    const small = await pdf(["Wash your hands for 20 seconds."]);
    const end = "\n%%EOF\n";
    const sized = (n: number) => {
      const file = new Uint8Array(n).fill(32);
      file.set(small);
      file.set(strToU8(end), n - end.length);
      return file;
    };
    const max = FILE_TYPES.pdf.maxBytes;
    expect((await extractText(sized(max), PDF))[0].text).toContain("Wash your hands");
    await expect(extractText(sized(max + 1), PDF)).rejects.toMatchObject(problem("too_large"));
  }, 30_000);
  it("never saves half a text when a file lies about its size", async () => {
    const file = docx(p("Wash your hands now. ".repeat(200)));
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const entries = [...file.keys()].filter(
      (i) => i + 46 < file.length && view.getUint32(i, true) === 0x02014b50,
    );
    expect(entries).toHaveLength(2);
    for (const i of entries) view.setUint32(i + 24, 200, true); // "200 bytes unpacked"
    await expect(extractText(file, DOCX)).rejects.toMatchObject(problem("broken_file"));
  });
  it("leaves the bytes it was given unchanged, also in a Buffer", async () => {
    const made = await pdf(["Wash your hands for 20 seconds."]);
    const file = Buffer.alloc(made.length); // memory of its own, like a large file from the disk
    file.set(made);
    const copy = Buffer.from(made);
    await extractText(file, PDF);
    expect(file.equals(copy)).toBe(true);
  });
  it("fetches nothing and writes nothing to the console", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    await extractText(await pdf(["See https://example.org/secret for more."]), PDF);
    const entity = '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>';
    const [section] = await extractText(
      docx(`${entity}${p("Wash your hands &e; every time.")}`),
      DOCX,
    );
    expect(section.text).toContain("&e;"); // never replaced by the content of a file
    await extractText(strToU8("%PDF-1.7 kowalski\n%%EOF"), PDF).catch(() => undefined);
    expect(fetch).not.toHaveBeenCalled();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
  it("says that a PDF with a password is encrypted", async () => {
    // Only the shape matters: a lock that the empty password does not open.
    const hex = (n: number) => `<${"41".repeat(n)}>`;
    let text = "%PDF-1.4\n";
    const offsets = [
      "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
      "2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj",
      `3 0 obj<</Filter/Standard/V 2/R 3/Length 128/P -4/O ${hex(32)}/U ${hex(32)}>>endobj`,
    ].map((object) => {
      const at = text.length;
      text += `${object}\n`;
      return `${String(at).padStart(10, "0")} 00000 n \n`;
    });
    const start = text.length;
    text += `xref\n0 4\n0000000000 65535 f \n${offsets.join("")}`;
    text += `trailer<</Size 4/Root 1 0 R/Encrypt 3 0 R/ID[${hex(16)}${hex(16)}]>>\n`;
    text += `startxref\n${start}\n%%EOF`;
    await expect(extractText(strToU8(text), PDF)).rejects.toMatchObject(problem("encrypted"));
  });
  it("refuses a part that unpacks to a huge size, before unpacking it", async () => {
    const bomb = zipSync({ ...TYPES, "word/document.xml": new Uint8Array(21 * 1024 * 1024) });
    expect(bomb.length).toBeLessThan(100_000);
    await expect(extractText(bomb, DOCX)).rejects.toMatchObject(problem("too_large"));
  });
  it("stays fast with a file made of open tags", async () => {
    const start = performance.now();
    await extractText(docx("<w:t ".repeat(400_000)), DOCX).catch(() => undefined);
    await extractText(docx(p("word ".repeat(50_000)) + "<w:t>&amp".repeat(100_000)), DOCX);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
  it("stops between two pages when the time is over", async () => {
    const file = await pdf(["One page of text here"]);
    await expect(extractText(file, PDF, AbortSignal.abort())).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
  });
});

describe("cutting into pieces", () => {
  it("never crosses a page and keeps short lines together", () => {
    const pieces = makePieces([
      { page: 1, text: "Title\n\n  Line   one. \n" },
      { page: 2, text: " - \n" },
      { page: 3, text: "Last page" },
    ]);
    expect(pieces).toEqual([
      { page: 1, content: "Title\nLine one." },
      { page: 3, content: "Last page" },
    ]);
  });
  it("cuts long text at sentences, and loses nothing", () => {
    const text = Array.from({ length: 90 }, (_, i) => `This is sentence number ${i}.`).join(" ");
    const pieces = makePieces([{ page: null, text }]);
    expect(pieces.length).toBeGreaterThan(2);
    for (const { content } of pieces) {
      expect(content.length).toBeLessThanOrEqual(PIECE_CHARACTERS);
      expect(content.endsWith(".")).toBe(true);
    }
    expect(pieces.map((x) => x.content).join(" ")).toBe(text);
    // No spaces, and characters that take two units each.
    const endless = "\u{1F9E4}a".repeat(1_500);
    const cut = makePieces([{ page: null, text: endless }]).map((x) => x.content);
    expect(cut.join("").replaceAll("\n", "")).toBe(endless);
    expect(cut.every((x) => x.isWellFormed())).toBe(true);
  });
  it("refuses more text than the table takes, and no text at all", () => {
    const pages = Array.from({ length: 2_001 }, (_, i) => ({ page: i + 1, text: "word" }));
    expect(() => makePieces(pages)).toThrow("too_large");
    expect(() => makePieces([{ page: 1, text: " . \n-" }])).toThrow("no_text");
  });
  it("removes characters that cannot be saved or that hide text", () => {
    expect(cleanText("a\u0000b​c‮d\ud800\r\nnext word")).toBe("abcd�\nnext word");
  });
  it("hides emails, Medicare numbers and keys, and keeps training numbers", () => {
    const key = "AKIA" + "ABCDEFGHIJKLMNOP";
    expect(cleanText(`Ask jo.lee@example.org or 2123 45670 1. Password: hunter22 ${key}`)).toBe(
      "Ask [email removed] or [number removed]. Password: [removed] [key removed]",
    );
    const training = "Call 13 11 26. Wash 20 seconds, 36.5 degrees, year 2026.";
    expect(cleanText(training)).toBe(training);
    const label = "PRIVATE KEY-----";
    expect(cleanText(`-----BEGIN ${label}\nabc\ndef\n-----END ${label}\nok`)).toBe(
      "[key removed]\nok",
    );
  });
});

describe("the reading worker", () => {
  const job = (over: Partial<ReadJob> = {}): ReadJob => ({
    organizationId: "o",
    materialId: "m",
    claimToken: "t",
    attempt: 1,
    storageKey: "org/secret-key",
    mimeType: DOCX,
    sizeBytes: 10,
    ...over,
  });
  const good = docx(p("Wash your hands for 20 seconds."));
  function setup(jobs: ReadJob[], over: Partial<ReaderStore> = {}) {
    const store: ReaderStore = {
      claim: async () => jobs.shift() ?? null,
      complete: vi.fn(async () => true),
      fail: vi.fn(async () => "failed" as const),
      purgeRequests: async () => 3,
      ...over,
    };
    const lines: unknown[] = [];
    const write = (...args: unknown[]) => void lines.push(args);
    const log = { info: write, warn: write, error: write };
    return { store, log, readPieces, text: () => JSON.stringify(lines) };
  }

  it("reads every waiting file, and one bad file does not stop the others", async () => {
    const s = setup([job({ materialId: "bad" }), job({ materialId: "good" })]);
    const files = [strToU8("broken"), good];
    expect(await runReader({ ...s, readFile: async () => files.shift()! })).toEqual({
      ready: 1,
      failed: 1,
      postponed: 0,
      lost: 0,
      purged: 3,
      purgeComplete: true,
      stopped: "done",
    });
    expect(s.store.fail).toHaveBeenCalledWith(
      expect.objectContaining({ materialId: "bad" }),
      "broken_file",
    );
    expect(s.store.complete).toHaveBeenCalledWith(expect.objectContaining({ materialId: "good" }), [
      { page: null, content: "Wash your hands for 20 seconds." },
    ]);
    expect(s.text()).not.toMatch(/Wash|secret-key/);
  });
  it("reports storage problems as short ones, and late results as lost", async () => {
    const s = setup([job(), job()], {
      fail: vi.fn(async () => "queued" as const),
      complete: async () => false,
    });
    const readFile = vi
      .fn()
      .mockRejectedValueOnce(new Error("bucket org/secret-key"))
      .mockResolvedValue(good);
    expect(await runReader({ ...s, readFile })).toMatchObject({ postponed: 1, lost: 1, ready: 0 });
    expect(s.store.fail).toHaveBeenCalledWith(expect.anything(), "storage_unavailable");
    expect(s.text()).not.toContain("secret-key");
  });
  it("a wrong file is final, and the code of the file reader is kept", async () => {
    const s = setup([job()]);
    const readFile = async () => {
      throw new ReadError("too_large");
    };
    expect(await runReader({ ...s, readFile })).toMatchObject({ failed: 1 });
    expect(s.store.fail).toHaveBeenCalledWith(expect.anything(), "too_large");
  });
  it("a file that takes too long is given up, and the next one is read", async () => {
    const s = setup([job({ materialId: "slow" }), job()]);
    const slow: typeof readPieces = (bytes, type, signal) =>
      s.store.fail && vi.mocked(s.store.fail).mock.calls.length === 0
        ? new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          )
        : readPieces(bytes, type, signal);
    const result = await runReader(
      { ...s, readPieces: slow, readFile: async () => good },
      { jobTimeoutMs: 200 },
    );
    expect(result).toMatchObject({ failed: 1, ready: 1 });
    expect(s.store.fail).toHaveBeenCalledWith(
      expect.objectContaining({ materialId: "slow" }),
      "too_large",
    );
  });
  it("an unknown problem is tried again, without its text in the log", async () => {
    const s = setup([job()], { fail: vi.fn(async () => "queued" as const) });
    const broken = async () => {
      throw new Error("kowalski");
    };
    const result = await runReader({ ...s, readPieces: broken, readFile: async () => good });
    expect(result).toMatchObject({ postponed: 1 });
    expect(s.store.fail).toHaveBeenCalledWith(expect.anything(), "internal");
    expect(s.text()).not.toContain("kowalski");
  });
  it("a text that cannot be saved does not stop the others", async () => {
    for (const [code, expected] of [
      ["23514", "internal"],
      ["57014", "database_unavailable"],
    ]) {
      const complete = vi
        .fn<ReaderStore["complete"]>()
        .mockRejectedValueOnce(Object.assign(new Error("Wash your hands"), { code }))
        .mockResolvedValue(true);
      const s = setup([job(), job()], { complete });
      const result = await runReader({ ...s, readFile: async () => good });
      expect(result).toMatchObject({ failed: 1, ready: 1, stopped: "done" });
      expect(s.store.fail).toHaveBeenCalledWith(expect.anything(), expected);
      expect(s.text()).not.toContain("Wash");
    }
  });
  it("ends the run when the database is away, also for the report", async () => {
    const down = async () => {
      throw Object.assign(new Error("password in text"), { code: "ECONNREFUSED" });
    };
    const s = setup([job(), job()], { complete: down, fail: down });
    expect(await runReader({ ...s, readFile: async () => good })).toMatchObject({
      stopped: "error",
      ready: 0,
    });
    expect(s.text()).toContain("db_unavailable");
    expect(s.text()).not.toContain("password");
  });
  it("deletes old log rows until none is left, but does not forget the reading", async () => {
    const left = [PURGE_BATCH, PURGE_BATCH, 7];
    const s = setup([job()], { purgeRequests: vi.fn(async () => left.shift()!) });
    expect(await runReader({ ...s, readFile: async () => good })).toMatchObject({
      purged: 2 * PURGE_BATCH + 7,
      purgeComplete: true,
      ready: 1,
    });
    expect(s.store.purgeRequests).toHaveBeenCalledTimes(3);

    // Endless old rows: it stops after its time, reads the file, and says so.
    let time = 0;
    const endless = setup([job()], {
      purgeRequests: async () => {
        time += 25_000;
        return PURGE_BATCH;
      },
    });
    const result = await runReader(
      { ...endless, readFile: async () => good },
      { now: () => time, budgetMs: 600_000 },
    );
    expect(time).toBeLessThan(PURGE_BUDGET_MS + 25_000);
    expect(result).toMatchObject({ purged: 3 * PURGE_BATCH, purgeComplete: false, ready: 1 });
    expect(endless.text()).toContain("left for the next run");
  });
  it("stops at its limits and at a database error", async () => {
    const many = () => setup(Array.from({ length: 5 }, () => job()));
    const readFile = async () => good;
    expect(await runReader({ ...many(), readFile }, { maxJobs: 2 })).toMatchObject({
      ready: 2,
      stopped: "max_jobs",
    });

    let time = 0;
    const slowRead = async () => {
      time += 60;
      return good;
    };
    const options = { budgetMs: 1_000 + 110, jobTimeoutMs: 1_000, now: () => time };
    expect(await runReader({ ...many(), readFile: slowRead }, options)).toMatchObject({
      ready: 2,
      stopped: "budget",
    });

    const broken = setup([], {
      claim: async () => {
        throw Object.assign(new Error("password in text"), { code: "57P01" });
      },
    });
    expect(await runReader({ ...broken, readFile })).toMatchObject({ stopped: "error" });
    expect(broken.text()).not.toContain("password");
  });
});

describe("getting the file", () => {
  const job = { storageKey: "key", mimeType: PDF, sizeBytes: 4 };
  const signal = new AbortController().signal;
  const reader = (bytes: Uint8Array) => {
    const readRange = vi.fn(async () => bytes);
    return { readRange, read: materialFileReader({ readRange }) };
  };

  it("loads only checked files, from the area of published files", async () => {
    const { read, readRange } = reader(new Uint8Array(4));
    expect(await read(job, signal)).toHaveLength(4);
    expect(readRange).toHaveBeenCalledExactlyOnceWith("files", "key", 0, 5);
  });
  it("does not load a file of another kind or size at all", async () => {
    const { read, readRange } = reader(new Uint8Array(4));
    const max = FILE_TYPES.pdf.maxBytes;
    await expect(read({ ...job, sizeBytes: max + 1 }, signal)).rejects.toMatchObject(
      problem("too_large"),
    );
    for (const mimeType of ["image/png", FILE_TYPES.mp4.mimeType, "application/zip"]) {
      await expect(read({ ...job, mimeType }, signal)).rejects.toMatchObject(
        problem("broken_file"),
      );
    }
    expect(readRange).not.toHaveBeenCalled();
  });
  it("a changed size is final; nothing at all is a problem of the storage", async () => {
    for (const n of [3, 5]) {
      await expect(reader(new Uint8Array(n)).read(job, signal)).rejects.toMatchObject(
        problem("broken_file"),
      );
    }
    const error = await reader(new Uint8Array(0))
      .read(job, signal)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ReadError);
  });
  it("does not wait longer than its time", async () => {
    const read = materialFileReader({ readRange: () => new Promise<Uint8Array>(() => {}) });
    await expect(read(job, AbortSignal.timeout(20))).rejects.toHaveProperty("name", "TimeoutError");
  });
});
