import { inflateSync } from "node:zlib";
import { PDFArray, PDFDocument, PDFName, PDFRawStream, type PDFRef } from "pdf-lib";

/**
 * Test helper (Stage 12.7): the text drawn on each page of a PDF made with pdf-lib's standard
 * fonts, read back from the saved FILE (not from the code that drew it) - page content streams
 * are inflated and every `<hex> Tj` string is decoded from WinAnsi.
 */

// WinAnsi bytes 0x80-0x9F that differ from Latin-1 (the ones our text can contain).
const WIN_ANSI: Record<number, string> = {
  0x80: "€",
  0x85: "…",
  0x91: "‘",
  0x92: "’",
  0x93: "“",
  0x94: "”",
  0x95: "•",
  0x96: "–",
  0x97: "—",
};

const decode = (hex: string) => {
  let out = "";
  for (let i = 0; i < hex.length; i += 2) {
    const b = parseInt(hex.slice(i, i + 2), 16);
    out += WIN_ANSI[b] ?? String.fromCharCode(b);
  }
  return out;
};

export interface PdfTextItem {
  text: string;
  /** "Helvetica" or "Helvetica-Bold". */
  font: string;
  size: number;
  x: number;
  y: number;
}

export interface PdfPageText {
  width: number;
  height: number;
  /** Every drawn string with its font, size and position, in drawing order. */
  items: PdfTextItem[];
  /** Every drawn string, in drawing order. */
  strings: string[];
  /** The strings joined with "\n". */
  text: string;
}

export async function pdfPages(bytes: Uint8Array): Promise<PdfPageText[]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => {
    const contents = page.node.Contents();
    const refs: PDFRef[] = [];
    if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) refs.push(contents.get(i) as PDFRef);
    } else if (contents) {
      refs.push(contents as unknown as PDFRef);
    }
    let ops = "";
    for (const ref of refs) {
      const stream = (doc.context.lookup(ref) ?? ref) as PDFRawStream;
      const raw = Buffer.from(stream.contents);
      ops += stream.dict.get(PDFName.of("Filter"))
        ? inflateSync(raw).toString("latin1")
        : raw.toString("latin1");
      ops += "\n";
    }
    const items = [
      ...ops.matchAll(
        /\/([A-Za-z-]+)-\d+ ([\d.]+) Tf\n[^<]*?1 0 0 1 ([\d.-]+) ([\d.-]+) Tm\n<([0-9A-Fa-f]*)> Tj/g,
      ),
    ].map((m) => ({
      font: m[1],
      size: Number(m[2]),
      x: Number(m[3]),
      y: Number(m[4]),
      text: decode(m[5]),
    }));
    const strings = items.map((i) => i.text);
    const { width, height } = page.getSize();
    return { width, height, items, strings, text: strings.join("\n") };
  });
}

/** All pages' text. */
export async function pdfText(bytes: Uint8Array): Promise<string> {
  return (await pdfPages(bytes)).map((p) => p.text).join("\n");
}
