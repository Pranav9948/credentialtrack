import { unzipSync } from "fflate";
import { FILE_TYPES, MB, kindForMimeType, validateFileContent } from "@/lib/file-rules";

/**
 * Reads the text of an approved material (Stage 14.3): PDF, Word and PowerPoint.
 *
 * The files come from people, so every step has a limit: file size, unpacked size, pages, text and
 * time. A step can only stop itself between two pages; ./isolated.ts stops it at any moment.
 * Nothing in a file is ever run or fetched; only its letters are read. Not read: pictures
 * (also scanned pages), comments, deleted text and speaker notes, because learners may not see
 * them in the document either.
 */
export interface TextSection {
  /** Page of a PDF, number of a slide. Word files have no fixed pages: null. */
  page: number | null;
  text: string;
}

export const READ_FAILURES = ["no_text", "encrypted", "broken_file", "too_large"] as const;
export type ReadFailure = (typeof READ_FAILURES)[number];

/** A final problem of the file itself: trying again would not help. */
export class ReadError extends Error {
  constructor(readonly code: ReadFailure) {
    super(`The file cannot be read: ${code}`);
    this.name = "ReadError";
  }
}

export const READ_LIMITS = {
  pages: 1000,
  characters: 2_000_000,
  /** One unpacked part of an Office file, and all parts together. */
  partBytes: 20 * MB,
  unpackedBytes: 60 * MB,
  /** Below this many letters a file has no usable text (for example a scan). */
  minLetters: 20,
} as const;

export async function extractText(
  bytes: Uint8Array,
  mimeType: string,
  signal?: AbortSignal,
): Promise<TextSection[]> {
  const kind = kindForMimeType(mimeType);
  if (kind !== "pdf" && kind !== "docx" && kind !== "pptx") throw new ReadError("broken_file");
  // The same check as after the upload: size, kind, complete, no macros, no password.
  const check = validateFileContent(bytes, kind);
  if (!check.ok) {
    if (check.problem === "too-large") throw new ReadError("too_large");
    throw new ReadError(check.problem === "encrypted" ? "encrypted" : "broken_file");
  }
  const sections =
    kind === "pdf"
      ? await pdfText(bytes, signal)
      : kind === "docx"
        ? docxText(bytes)
        : pptxText(bytes);

  let letters = 0;
  let characters = 0;
  for (const { text } of sections) {
    characters += text.length;
    letters += text.match(/\p{L}/gu)?.length ?? 0;
  }
  if (characters > READ_LIMITS.characters) throw new ReadError("too_large");
  if (letters < READ_LIMITS.minLetters) throw new ReadError("no_text");
  return sections;
}

// ---------------------------------------------------------------------------------- PDF
async function pdfText(bytes: Uint8Array, signal?: AbortSignal): Promise<TextSection[]> {
  const { getDocumentProxy } = await import("unpdf");
  let doc;
  try {
    // A real copy (Buffer.slice is none): PDF.js takes the memory over. verbosity 0: it must not
    // write file content to the log.
    doc = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0, enableXfa: false });
  } catch (error) {
    const encrypted = error instanceof Error && error.name === "PasswordException";
    throw new ReadError(encrypted ? "encrypted" : "broken_file");
  }
  try {
    if (doc.numPages > READ_LIMITS.pages) throw new ReadError("too_large");
    const sections: TextSection[] = [];
    let characters = 0;
    for (let n = 1; n <= doc.numPages; n++) {
      signal?.throwIfAborted();
      let text = "";
      try {
        const page = await doc.getPage(n);
        for (const item of (await page.getTextContent()).items) {
          if ("str" in item) text += item.str + (item.hasEOL ? "\n" : "");
        }
        page.cleanup();
      } catch {
        throw new ReadError("broken_file");
      }
      characters += text.length;
      if (characters > READ_LIMITS.characters) throw new ReadError("too_large");
      sections.push({ page: n, text });
    }
    return sections;
  } finally {
    await doc.loadingTask.destroy().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------- Office
/** Unpacks only the parts asked for. The declared sizes are checked before anything is unpacked. */
function unpack(bytes: Uint8Array, wanted: (name: string) => boolean): Map<string, string> {
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: ({ name, originalSize }) => {
        if (!wanted(name)) return false;
        total += originalSize;
        if (originalSize > READ_LIMITS.partBytes || total > READ_LIMITS.unpackedBytes) {
          throw new ReadError("too_large");
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof ReadError) throw error;
    throw new ReadError("broken_file");
  }
  const decoder = new TextDecoder("utf-8");
  const parts = new Map<string, string>();
  for (const [name, data] of Object.entries(files)) {
    const xml = decoder.decode(data);
    // A part that is longer than its declared size arrives cut off. Never save half a text.
    if (!/<\/[\w:.-]{1,100}>\s{0,100}$/.test(xml.slice(-300))) throw new ReadError("broken_file");
    parts.set(name, xml);
  }
  return parts;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decodeXml = (text: string) =>
  text.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi,
    (_, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()];
      const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    },
  );

/** Every tag with the text after it, in one pass over the file (no regular expression on it). */
function* tags(
  xml: string,
): Generator<{ name: string; close: boolean; tag: string; text: string }> {
  let at = xml.indexOf("<");
  while (at >= 0) {
    const end = xml.indexOf(">", at);
    if (end < 0) return;
    const next = xml.indexOf("<", end);
    const tag = xml.slice(at + 1, end);
    const close = tag.startsWith("/");
    // "w:t xml:space=..." -> "t"
    const full = /^\/?([\w.-]{1,40}:)?([\w.-]{1,60})/.exec(tag);
    yield {
      name: full?.[2] ?? "",
      close,
      tag,
      text: xml.slice(end + 1, next < 0 ? undefined : next),
    };
    at = next;
  }
}

/**
 * The visible text: <t> parts, with a new line after each paragraph. Skipped: the second copy that
 * Office keeps of some text boxes (<Fallback>). Deleted text is in <delText> and so never read.
 */
function officeText(xml: string): string {
  let out = "";
  let fallback = 0;
  for (const { name, close, tag, text } of tags(xml)) {
    const empty = tag.endsWith("/");
    if (name === "Fallback" && !empty) fallback += close ? -1 : 1;
    if (fallback > 0) continue;
    if (name === "t" && !close && !empty) out += decodeXml(text);
    else if (name === "tab" && !close) out += " ";
    else if (((name === "br" || name === "cr") && !close) || (name === "p" && close)) out += "\n";
    else if (name === "tc" && close) out += " ";
  }
  return out;
}

const DOCX_MAIN = FILE_TYPES.docx.mainPart;

function docxText(bytes: Uint8Array): TextSection[] {
  const xml = unpack(bytes, (name) => name === DOCX_MAIN).get(DOCX_MAIN);
  if (xml === undefined) throw new ReadError("broken_file");
  return [{ page: null, text: officeText(xml) }];
}

const PPTX_MAIN = FILE_TYPES.pptx.mainPart;
const PPTX_RELS = "ppt/_rels/presentation.xml.rels";
const attribute = (tag: string, name: string) =>
  new RegExp(`(?:^|\\s)${name}="([^"]{0,500})"`).exec(tag)?.[1];

/** The slides in the order of the presentation, so that the number is the one people see. */
function pptxText(bytes: Uint8Array): TextSection[] {
  const parts = unpack(
    bytes,
    (name) => name === PPTX_MAIN || name === PPTX_RELS || /^ppt\/slides\/[^/]+\.xml$/.test(name),
  );
  const main = parts.get(PPTX_MAIN);
  const rels = parts.get(PPTX_RELS);
  if (main === undefined || rels === undefined) throw new ReadError("broken_file");
  const targets = new Map<string, string>();
  for (const { name, tag } of tags(rels)) {
    const id = name === "Relationship" ? attribute(tag, "Id") : undefined;
    const target = id && attribute(tag, "Target");
    if (id && target) targets.set(id, target.replace(/^\/ppt\//, "").replace(/^\.\//, ""));
  }
  const sections: TextSection[] = [];
  for (const { name, tag } of tags(main)) {
    if (name !== "sldId") continue;
    if (sections.length >= READ_LIMITS.pages) throw new ReadError("too_large");
    const xml = parts.get(`ppt/${targets.get(attribute(tag, "r:id") ?? "") ?? ""}`);
    sections.push({ page: sections.length + 1, text: xml === undefined ? "" : officeText(xml) });
  }
  return sections;
}
