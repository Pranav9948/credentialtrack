import "server-only";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

/**
 * The certificate PDF (Stage 11.7), generated on the server with pdf-lib - pure JavaScript, no
 * external process, no network, no files read.
 *
 * Fonts: the PDF standard fonts Helvetica and Helvetica-Bold (WinAnsi encoding, no font files
 * embedded). They cover English and most Western European letters. Any other character is first
 * simplified (accents removed: "ő" -> "o") and otherwise replaced with "?" - a documented
 * limitation (a Unicode font would need an extra package, @pdf-lib/fontkit, and a font file).
 *
 * Deterministic: the same input always gives the same bytes (the document dates are the issue
 * date, nothing random), so a stored document can be checked against its recorded SHA-256.
 * The PDF shows WHAT was issued (it never says "valid" or "revoked"): the current state is
 * always the verification page's answer, reached through the printed link.
 */
export interface CertificatePdfInput {
  number: string;
  title: string;
  holderName: string;
  organizationName: string;
  issuedAt: Date;
  /** null = never expires. */
  expiresAt: Date | null;
  verificationCode: string;
  /** Absolute link to the public verification page for this code. */
  verificationUrl: string;
}

/** Documents above this are refused (also enforced by the database: certificate_documents_size). */
export const MAX_CERTIFICATE_PDF_BYTES = 1024 * 1024;

const PAGE = { width: 841.89, height: 595.28 }; // A4 landscape, in points
const MARGIN = 60;
const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.38, 0.38, 0.42);
const ACCENT = rgb(0.12, 0.29, 0.49);

/** "5 December 2026" - calendar date in UTC (the expiry is computed in UTC calendar months). */
export function pdfDate(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(d);
}

/**
 * Text the standard font can draw: control characters removed, whitespace collapsed, every
 * character outside the font's character set simplified (accents removed) or replaced by "?".
 * Pure; exported for tests.
 */
export function toFontText(text: string, supported: ReadonlySet<number>): string {
  let out = "";
  for (const ch of text.normalize("NFC").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")) {
    const cp = ch.codePointAt(0)!;
    if (supported.has(cp)) {
      out += ch;
      continue;
    }
    const base = ch.normalize("NFD").replace(/\p{M}/gu, "");
    out += base.length > 0 && [...base].every((c) => supported.has(c.codePointAt(0)!)) ? base : "?";
  }
  return out.replace(/\s+/g, " ").trim();
}

/** Splits text into at most `maxLines` lines of at most `width` points (the last one cut "..."). */
export function wrapText(
  text: string,
  maxLines: number,
  measure: (s: string) => number,
  width: number,
): string[] {
  const lines: string[] = [];
  let current = "";
  const words = text.split(" ").filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    let word = words[i];
    // A single word wider than the line: cut it.
    while (measure(word) > width) {
      let cut = word.length - 1;
      while (cut > 1 && measure(word.slice(0, cut)) > width) cut--;
      if (current) {
        lines.push(current);
        current = "";
      }
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    const candidate = current ? `${current} ${word}` : word;
    if (measure(candidate) <= width) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = `${kept[maxLines - 1]}...`;
  while (last.length > 3 && measure(last) > width) last = `${last.slice(0, -4)}...`;
  kept[maxLines - 1] = last;
  return kept;
}

function centered(
  page: PDFPage,
  font: PDFFont,
  lines: readonly string[],
  size: number,
  top: number,
  color = INK,
): number {
  let y = top;
  for (const line of lines) {
    const w = font.widthOfTextAtSize(line, size);
    page.drawText(line, { x: (PAGE.width - w) / 2, y, size, font, color });
    y -= size * 1.3;
  }
  return y;
}

export async function renderCertificatePdf(input: CertificatePdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const charset = new Set(regular.getCharacterSet());
  const text = (s: string) => toFontText(s, charset);

  const number = text(input.number);
  const title = text(input.title) || "Certificate";
  const holder = text(input.holderName) || "Name not recorded";
  const organization = text(input.organizationName) || "-";
  const lineWidth = PAGE.width - 2 * MARGIN - 40;

  doc.setTitle(`Certificate ${number}`);
  doc.setSubject(title);
  doc.setAuthor(organization);
  doc.setCreator("CredentialTrack");
  doc.setProducer("CredentialTrack");
  doc.setCreationDate(input.issuedAt);
  doc.setModificationDate(input.issuedAt);

  const page = doc.addPage([PAGE.width, PAGE.height]);
  page.drawRectangle({
    x: 24,
    y: 24,
    width: PAGE.width - 48,
    height: PAGE.height - 48,
    borderColor: ACCENT,
    borderWidth: 3,
  });
  page.drawRectangle({
    x: 32,
    y: 32,
    width: PAGE.width - 64,
    height: PAGE.height - 64,
    borderColor: ACCENT,
    borderWidth: 0.75,
  });

  let y = PAGE.height - 100;
  y = centered(page, bold, ["CERTIFICATE"], 30, y, ACCENT) - 6;
  const titleLines = wrapText(title, 2, (s) => bold.widthOfTextAtSize(s, 20), lineWidth);
  y = centered(page, bold, titleLines, 20, y) - 14;
  y = centered(page, regular, ["This certifies that"], 13, y, MUTED) - 16;
  const holderLines = wrapText(holder, 2, (s) => bold.widthOfTextAtSize(s, 26), lineWidth);
  y = centered(page, bold, holderLines, 26, y) - 8;
  y = centered(
    page,
    regular,
    ["has met the requirements of this certificate, issued by"],
    13,
    y,
    MUTED,
  );
  const orgLines = wrapText(organization, 2, (s) => bold.widthOfTextAtSize(s, 15), lineWidth);
  centered(page, bold, orgLines, 15, y - 2);

  // Details (bottom left) and verification (bottom right).
  const details: [string, string][] = [
    ["Certificate number", number],
    ["Issued", pdfDate(input.issuedAt)],
    ["Valid until", input.expiresAt ? pdfDate(input.expiresAt) : "Does not expire"],
  ];
  let dy = 150;
  for (const [label, value] of details) {
    page.drawText(label, { x: MARGIN, y: dy, size: 9, font: regular, color: MUTED });
    page.drawText(value, { x: MARGIN, y: dy - 13, size: 12, font: bold, color: INK });
    dy -= 34;
  }
  const vx = PAGE.width / 2 + 20;
  const vWidth = PAGE.width - MARGIN - vx;
  page.drawText("Check this certificate's current status at", {
    x: vx,
    y: 150,
    size: 9,
    font: regular,
    color: MUTED,
  });
  let uy = 137;
  for (const line of wrapText(
    text(input.verificationUrl),
    3,
    (s) => regular.widthOfTextAtSize(s, 9),
    vWidth,
  )) {
    page.drawText(line, { x: vx, y: uy, size: 9, font: regular, color: ACCENT });
    uy -= 12;
  }
  page.drawText("Verification code", { x: vx, y: uy - 8, size: 9, font: regular, color: MUTED });
  page.drawText(text(input.verificationCode), {
    x: vx,
    y: uy - 21,
    size: 12,
    font: bold,
    color: INK,
  });

  return doc.save({ useObjectStreams: false });
}
