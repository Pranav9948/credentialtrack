import { deflateSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { FILE_TYPES } from "@/lib/file-rules";
import { isolatedReader } from "@/server/assistant/isolated";

/**
 * Stage 14.3: the reading thread, started for real with the options of the local command. The
 * prepared files here are harmless, but would stop a reader without a limit.
 */
const DOCX = FILE_TYPES.docx.mimeType;
const PDF = FILE_TYPES.pdf.mimeType;
const options = {
  entry: new URL("../../src/server/assistant/read-thread.ts", import.meta.url),
  execArgv: [
    "--conditions=react-server",
    "--experimental-transform-types",
    "--no-warnings",
    "--import",
    "./scripts/lib/register-src-hooks.mjs",
  ],
};
const docx = (text: string) =>
  zipSync({
    "[Content_Types].xml": strToU8("<Types></Types>"),
    "word/document.xml": strToU8(`<w:document><w:p><w:t>${text}</w:t></w:p></w:document>`),
  });
/** A small PDF whose only page unpacks to `times` copies of `unit`. */
function pdf(unit: string, times: number) {
  const page = deflateSync(Buffer.from(`BT /F1 12 Tf ${unit.repeat(times)} ET`));
  return Buffer.concat([
    Buffer.from(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
        "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
        "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R" +
        "/Resources<</Font<</F1 5 0 R>>>>>>endobj\n" +
        `4 0 obj<</Length ${page.length}/Filter/FlateDecode>>stream\n`,
    ),
    page,
    Buffer.from(
      "\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n" +
        "trailer<</Root 1 0 R/Size 6>>\n%%EOF",
    ),
  ]);
}
const time = (ms: number) => AbortSignal.timeout(ms);

describe("reading in a thread of its own", () => {
  it("returns the pieces, and does not take the bytes away", async () => {
    const read = isolatedReader(options);
    const file = docx("Wash your hands for 20 seconds.");
    const size = file.length;
    expect(await read(file, DOCX, time(20_000))).toEqual([
      { page: null, content: "Wash your hands for 20 seconds." },
    ]);
    expect(file.length).toBe(size);
    expect(await read(pdf("(Wash your hands every time.) Tj ", 1), PDF, time(20_000))).toEqual([
      { page: 1, content: "Wash your hands every time." },
    ]);
  }, 45_000);
  it("passes on the code of a file problem", async () => {
    const read = isolatedReader(options);
    for (const [bytes, code] of [
      [strToU8("broken"), "broken_file"],
      [docx("- 1 -"), "no_text"],
    ] as const) {
      await expect(read(bytes, DOCX, time(20_000))).rejects.toMatchObject({
        name: "ReadError",
        code,
      });
    }
  }, 45_000);
  it("ends a file that keeps it busy inside one page", async () => {
    const start = performance.now();
    const busy = pdf("q Q ", 25_000_000); // 100 MB of commands, about 12 seconds of work
    expect(busy.length).toBeLessThan(200_000);
    const made = performance.now() - start;
    await expect(isolatedReader(options)(busy, PDF, time(3_000))).rejects.toHaveProperty(
      "name",
      "TimeoutError",
    );
    expect(performance.now() - start - made).toBeLessThan(6_000);
  }, 45_000);
  it("ends a file that takes too much memory", async () => {
    const huge = pdf(" ", 300 * 1024 * 1024);
    expect(huge.length).toBeLessThan(1_000_000);
    await expect(
      isolatedReader({ ...options, memoryLimitMb: 150 })(huge, PDF, time(30_000)),
    ).rejects.toMatchObject({ name: "ReadError", code: "too_large" });
  }, 60_000);
  it("shows nothing of what the thread writes, and gives it no settings", async () => {
    vi.stubEnv("PGPASSWORD", "kowalski");
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(process.stderr, "write");
    const program = (code: string) =>
      isolatedReader({
        entry: new URL(`data:text/javascript,${encodeURIComponent(code)}`),
        execArgv: [],
      });
    const bytes = docx("x");
    const spy = 'import { parentPort } from "node:worker_threads";';
    const content = program(
      `${spy} console.log("kowalski"); console.error("kowalski");
       parentPort.postMessage({ pieces: [{ page: null, content: String(process.env.PGPASSWORD) }] });`,
    );
    expect(await content(bytes, DOCX, time(20_000))).toEqual([
      { page: null, content: "undefined" },
    ]);
    // Unexpected ends: a fixed text only.
    for (const code of [
      'throw new Error("kowalski")',
      "process.exit(0)",
      `${spy} parentPort.postMessage({ failure: "kowalski" })`,
      `${spy} parentPort.postMessage({ error: true })`,
    ]) {
      const error = await program(code)(bytes, DOCX, time(20_000)).catch((e: unknown) => e);
      expect(String(error)).toMatch(/^Error: The reading thread (failed|ended early)$/);
    }
    for (const write of [out, err]) {
      expect(write.mock.calls.map(([text]) => String(text)).join("")).not.toContain("kowalski");
    }
    vi.unstubAllEnvs();
  }, 60_000);
});
