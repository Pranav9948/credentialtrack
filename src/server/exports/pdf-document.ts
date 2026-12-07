import "server-only";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { EXPORT_LIMITS } from "@/lib/report-exports/model";
import { ExportBuildError } from "@/lib/report-exports/worker";
import { toFontText, wrapText } from "@/server/training/certificate-pdf";

/**
 * The table document of a PDF report export (Stage 12.7, design §10, §19). pdf-lib only, as the
 * certificate PDF (Stage 11.7): the standard fonts Helvetica / Helvetica-Bold (WinAnsi - English
 * and most Western European letters; anything else is simplified or becomes "?", the existing
 * documented limitation, via the certificate PDF's `toFontText`), long text wrapped with its
 * `wrapText`. Nothing is read from disk or the network.
 *
 * Layout (landscape):
 *   page 1      header: "CredentialTrack", report title, organization, generation time, an
 *               optional filter line; then the sections;
 *   other pages a one-line running header ("... (continued)");
 *   tables      column headings in bold on a grey band, REPEATED at the top of every page the
 *               table continues on; rows are never split or clipped: a row that does not fit
 *               starts a new page; long values wrap inside their column;
 *   every page  footer: "CredentialTrack - Generated <time>" and "Page X of Y" (drawn once the
 *               page count is known).
 *
 * Limits are checked WHILE building, not only at the end (design §10):
 *   pages   more than `maxPages` (200) -> ExportBuildError("too_large") before the page is added;
 *   bytes   every drawing operation adds to an UPPER-BOUND estimate of the file size (the
 *           uncompressed operators; pdf-lib compresses page content, so the real file is
 *           smaller). The estimate passing `maxBytes` (10 MiB) stops immediately with
 *           `too_large`; the saved file is checked again (and again by the worker and by the
 *           database, migration 0037).
 * The document lives in memory only: when building stops, nothing has been written anywhere.
 *
 * Deterministic: the same rows and generation time give the same bytes (no random ids, the
 * dates in the metadata are the generation time).
 */

export type PageSize = readonly [width: number, height: number];
/** A4 and A3, landscape, in points. */
export const A4_LANDSCAPE: PageSize = [841.89, 595.28];
export const A3_LANDSCAPE: PageSize = [1190.55, 841.89];

export interface PdfColumn {
  heading: string;
  /** Share of the table width (relative to the other columns). */
  weight: number;
  align?: "left" | "right";
  /** A value that must fit on ONE line (e.g. a date or a certificate number): the column is
   * never narrower than it. */
  sample?: string;
}

export interface PdfLimits {
  maxBytes: number;
  maxPages: number;
}

/** Design §10: PDF ≤ 10 MiB and ≤ 200 pages. */
export const PDF_LIMITS: PdfLimits = {
  maxBytes: EXPORT_LIMITS.maxBytes.pdf,
  maxPages: 200,
};

export interface PdfHeader {
  title: string;
  organizationName: string;
  generatedAt: Date;
  /** e.g. "Filters: Category: Classroom; Learner: search applied". Omitted when empty. */
  subtitle?: string;
}

const MARGIN = 36;
const FOOTER_SPACE = 30;
const BODY_SIZE = 7.5;
const LINE = 9.2;
const PAD_X = 3;
const PAD_Y = 2.6;
const MAX_CELL_LINES = 12;
const MAX_HEADING_LINES = 4;
const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.38, 0.38, 0.42);
const ACCENT = rgb(0.12, 0.29, 0.49);
const BAND = rgb(0.9, 0.92, 0.95);
const ZEBRA = rgb(0.965, 0.97, 0.98);
const RULE = rgb(0.8, 0.82, 0.86);

// Upper-bound byte costs of what pdf-lib writes (uncompressed operators; checked by tests).
const COST = {
  document: 6_000,
  page: 600,
  text: 120,
  perChar: 2,
  shape: 110,
  font: 60,
} as const;

/** "2026-12-07 14:05 UTC" (UTC, like the rest of the exports). */
export const pdfTimestamp = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

interface Table {
  columns: readonly PdfColumn[];
  widths: number[];
  headingLines: string[][];
  headingHeight: number;
  rowIndex: number;
}

export class ReportPdfWriter {
  private readonly pages: PDFPage[] = [];
  private page!: PDFPage;
  private y = 0;
  private table: Table | null = null;
  private currentFont: PDFFont | null = null;
  private estimate: number = COST.document;
  private rows = 0;

  private constructor(
    private readonly doc: PDFDocument,
    private readonly regular: PDFFont,
    private readonly bold: PDFFont,
    private readonly charset: ReadonlySet<number>,
    private readonly size: PageSize,
    private readonly header: PdfHeader,
    private readonly limits: PdfLimits,
  ) {}

  static async create(
    size: PageSize,
    header: PdfHeader,
    limits: PdfLimits = PDF_LIMITS,
  ): Promise<ReportPdfWriter> {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const regular = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const charset = new Set(regular.getCharacterSet());
    const writer = new ReportPdfWriter(doc, regular, bold, charset, size, header, limits);
    doc.setTitle(writer.clean(`${header.title} - ${header.organizationName}`));
    doc.setProducer("CredentialTrack");
    doc.setCreator("CredentialTrack");
    doc.setCreationDate(header.generatedAt);
    doc.setModificationDate(header.generatedAt);
    writer.newPage();
    return writer;
  }

  /**
   * An upper bound of the data rows one page can hold (every row one line, the smallest header,
   * one-line headings). Used to refuse reports that cannot fit in `maxPages` before drawing.
   */
  static maxRowsPerPage(size: PageSize): number {
    const rowHeight = LINE + 2 * PAD_Y;
    const body = size[1] - MARGIN - 24 - (MARGIN + FOOTER_SPACE) - rowHeight;
    return Math.max(1, Math.floor(body / rowHeight));
  }

  /** Data rows added so far (all tables). */
  get rowCount(): number {
    return this.rows;
  }
  get pageCount(): number {
    return this.pages.length;
  }
  /** The current upper-bound size estimate in bytes. */
  get estimatedBytes(): number {
    return this.estimate;
  }

  private get width() {
    return this.size[0] - 2 * MARGIN;
  }
  private get bottom() {
    return MARGIN + FOOTER_SPACE;
  }

  /** Text the standard font can draw (no control characters; see the module comment). */
  clean(text: string): string {
    return toFontText(text, this.charset);
  }

  private charge(bytes: number) {
    this.estimate += bytes;
    if (this.estimate > this.limits.maxBytes) throw new ExportBuildError("too_large");
  }

  private use(font: PDFFont) {
    if (this.currentFont === font) return;
    this.page.setFont(font);
    this.currentFont = font;
    this.charge(COST.font);
  }

  private text(s: string, x: number, y: number, size: number, font: PDFFont, color = INK) {
    if (!s) return;
    this.use(font);
    this.page.drawText(s, { x, y, size, color });
    this.charge(COST.text + COST.perChar * s.length);
  }

  private rect(x: number, y: number, width: number, height: number, color = BAND) {
    this.page.drawRectangle({ x, y, width, height, color });
    this.charge(COST.shape);
  }

  private rule(y: number, thickness = 0.5) {
    this.page.drawLine({
      start: { x: MARGIN, y },
      end: { x: this.size[0] - MARGIN, y },
      thickness,
      color: RULE,
    });
    this.charge(COST.shape);
  }

  private wrap(text: string, font: PDFFont, size: number, width: number, maxLines: number) {
    const cleaned = this.clean(text);
    if (!cleaned) return [];
    return wrapText(cleaned, maxLines, (s) => font.widthOfTextAtSize(s, size), width);
  }

  /** A new page (the limit is checked BEFORE it is added) with its header. */
  private newPage() {
    if (this.pages.length >= this.limits.maxPages) throw new ExportBuildError("too_large");
    this.page = this.doc.addPage([this.size[0], this.size[1]]);
    this.pages.push(this.page);
    this.currentFont = null;
    this.charge(COST.page);
    const top = this.size[1] - MARGIN;
    const h = this.header;
    if (this.pages.length === 1) {
      this.text("CredentialTrack", MARGIN, top - 9, 9, this.bold, ACCENT);
      let y = top - 30;
      for (const line of this.wrap(h.title, this.bold, 16, this.width, 2)) {
        this.text(line, MARGIN, y, 16, this.bold);
        y -= 19;
      }
      for (const line of this.wrap(h.organizationName, this.regular, 11, this.width, 2)) {
        this.text(line, MARGIN, y, 11, this.regular);
        y -= 14;
      }
      this.text(`Generated ${pdfTimestamp(h.generatedAt)}`, MARGIN, y, 8.5, this.regular, MUTED);
      y -= 12;
      if (h.subtitle) {
        for (const line of this.wrap(h.subtitle, this.regular, 8.5, this.width, 3)) {
          this.text(line, MARGIN, y, 8.5, this.regular, MUTED);
          y -= 11;
        }
      }
      this.rule(y + 3, 0.8);
      this.y = y - 12;
    } else {
      const running = `CredentialTrack - ${h.organizationName} - ${h.title} (continued)`;
      const [line] = this.wrap(running, this.regular, 8, this.width, 1);
      this.text(line ?? "", MARGIN, top - 8, 8, this.regular, MUTED);
      this.rule(top - 13);
      this.y = top - 24;
    }
  }

  /** A section heading; it moves to a new page when it would end up alone at the bottom. */
  section(title: string) {
    this.table = null;
    if (this.y - 40 < this.bottom) this.newPage();
    else if (this.pages.length > 1 || this.y < this.size[1] - 140) this.y -= 4;
    for (const line of this.wrap(title, this.bold, 10.5, this.width, 2)) {
      this.text(line, MARGIN, this.y - 10.5, 10.5, this.bold);
      this.y -= 14;
    }
    this.y -= 4;
  }

  /** A short paragraph (e.g. "No rows match the selected filters."). */
  note(text: string) {
    for (const line of this.wrap(text, this.regular, 8.5, this.width, 6)) {
      if (this.y - LINE - 2 < this.bottom) this.newPage();
      this.text(line, MARGIN, this.y - 8.5, 8.5, this.regular, MUTED);
      this.y -= 11.5;
    }
    this.y -= 6;
  }

  /** Starts a table: its column headings are drawn now and on every page it continues on. */
  startTable(columns: readonly PdfColumn[]) {
    const widths = this.columnWidths(columns);
    const headingLines = columns.map((c, i) => {
      const lines = this.wrap(
        c.heading,
        this.bold,
        BODY_SIZE,
        widths[i] - 2 * PAD_X,
        MAX_HEADING_LINES,
      );
      return lines.length > 0 ? lines : [""];
    });
    const headingHeight = Math.max(...headingLines.map((l) => l.length)) * LINE + 2 * PAD_Y;
    this.table = { columns, widths, headingLines, headingHeight, rowIndex: 0 };
    // Keep the headings with at least one row.
    if (this.y - headingHeight - (LINE + 2 * PAD_Y) < this.bottom) this.newPage();
    this.drawHeadings();
  }

  /**
   * Column widths by weight, but never narrower than the longest word of the heading (so a
   * heading wraps between words, never inside one) or the column's one-line `sample`; the space
   * comes from the other columns in proportion to their weights. If these minimums cannot all
   * fit, the plain weights are used.
   */
  private columnWidths(columns: readonly PdfColumn[]): number[] {
    const min = columns.map(
      (c) =>
        Math.max(
          0,
          ...this.clean(c.heading)
            .split(" ")
            .map((w) => this.bold.widthOfTextAtSize(w, BODY_SIZE)),
          c.sample ? this.regular.widthOfTextAtSize(c.sample, BODY_SIZE) : 0,
        ) +
        2 * PAD_X +
        0.5,
    );
    const total = columns.reduce((s, c) => s + c.weight, 0);
    const byWeight = columns.map((c) => (c.weight / total) * this.width);
    if (min.reduce((s, w) => s + w, 0) > this.width) return byWeight;
    const fixed = new Set<number>();
    for (;;) {
      const fixedWidth = [...fixed].reduce((s, i) => s + min[i], 0);
      const freeWeight = columns.reduce((s, c, i) => (fixed.has(i) ? s : s + c.weight), 0);
      const widths = columns.map((c, i) =>
        fixed.has(i) ? min[i] : (c.weight / freeWeight) * (this.width - fixedWidth),
      );
      const tooNarrow = widths.findIndex((w, i) => !fixed.has(i) && w < min[i]);
      if (tooNarrow < 0) return widths;
      fixed.add(tooNarrow);
    }
  }

  private drawHeadings() {
    const t = this.table!;
    this.rect(MARGIN, this.y - t.headingHeight, this.width, t.headingHeight);
    let x = MARGIN;
    t.columns.forEach((c, i) => {
      let y = this.y - PAD_Y - BODY_SIZE;
      for (const line of t.headingLines[i]) {
        this.text(
          line,
          this.alignX(line, this.bold, x, t.widths[i], c.align),
          y,
          BODY_SIZE,
          this.bold,
        );
        y -= LINE;
      }
      x += t.widths[i];
    });
    this.y -= t.headingHeight;
  }

  private alignX(text: string, font: PDFFont, x: number, width: number, align?: "left" | "right") {
    if (align !== "right") return x + PAD_X;
    return x + width - PAD_X - font.widthOfTextAtSize(text, BODY_SIZE);
  }

  /**
   * One table row. Values are display text ("" for nothing). A row that does not fit on the
   * page moves - whole - to a new page, below the repeated headings. Never clipped.
   */
  addRow(values: readonly string[]) {
    const t = this.table;
    if (!t) throw new Error("PDF: startTable first");
    if (values.length !== t.columns.length) throw new Error("PDF: wrong number of cells");
    const cells = values.map((v, i) =>
      this.wrap(v, this.regular, BODY_SIZE, t.widths[i] - 2 * PAD_X, MAX_CELL_LINES),
    );
    const height = Math.max(1, ...cells.map((c) => c.length)) * LINE + 2 * PAD_Y;
    if (this.y - height < this.bottom) {
      this.newPage();
      this.drawHeadings();
    }
    if (t.rowIndex % 2 === 1) this.rect(MARGIN, this.y - height, this.width, height, ZEBRA);
    let x = MARGIN;
    t.columns.forEach((c, i) => {
      let y = this.y - PAD_Y - BODY_SIZE;
      for (const line of cells[i]) {
        this.text(
          line,
          this.alignX(line, this.regular, x, t.widths[i], c.align),
          y,
          BODY_SIZE,
          this.regular,
        );
        y -= LINE;
      }
      x += t.widths[i];
    });
    this.y -= height;
    t.rowIndex++;
    this.rows++;
  }

  /** Ends the current table with a closing rule and some space. */
  endTable() {
    if (this.table) {
      this.rule(this.y);
      this.y -= 14;
    }
    this.table = null;
  }

  /** Draws every page's footer ("Page X of Y") and returns the file (checked against the limit). */
  async finish(): Promise<Uint8Array> {
    this.endTable();
    const total = this.pages.length;
    const left = `CredentialTrack - Generated ${pdfTimestamp(this.header.generatedAt)}`;
    for (let i = 0; i < total; i++) {
      this.page = this.pages[i];
      this.currentFont = null;
      const y = MARGIN + 6;
      this.rule(MARGIN + 16);
      this.text(left, MARGIN, y, 7.5, this.regular, MUTED);
      const right = `Page ${i + 1} of ${total}`;
      const w = this.regular.widthOfTextAtSize(right, 7.5);
      this.text(right, this.size[0] - MARGIN - w, y, 7.5, this.regular, MUTED);
    }
    const bytes = await this.doc.save({ useObjectStreams: false });
    if (bytes.length > this.limits.maxBytes) throw new ExportBuildError("too_large");
    return bytes;
  }
}
