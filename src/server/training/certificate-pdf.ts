import "server-only";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

/**
 * The certificate PDF (Stage 11.7), generated on the server with pdf-lib - pure JavaScript, no
 * external process, no network, no files read.
 *
 * Fonts: the PDF standard fonts Times and Helvetica (WinAnsi encoding, no font files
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
// Stage 13.2 design: cream paper, deep teal and gold, classic serif type.
const PAPER = rgb(0.992, 0.984, 0.962);
const INK = rgb(0.11, 0.12, 0.14);
const MUTED = rgb(0.37, 0.39, 0.42);
const TEAL = rgb(0.05, 0.27, 0.27);
const GOLD = rgb(0.71, 0.56, 0.25);
const GOLD_LIGHT = rgb(0.86, 0.75, 0.48);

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

// ---------------------------------------------------------------------------- drawing helpers

type Color = ReturnType<typeof rgb>;

/** Width of `text` drawn with extra space between the letters. */
function spacedWidth(font: PDFFont, text: string, size: number, tracking: number): number {
  const chars = [...text];
  return (
    chars.reduce((w, ch) => w + font.widthOfTextAtSize(ch, size), 0) +
    tracking * Math.max(0, chars.length - 1)
  );
}

/** Draws one line centered on `cx`, letter by letter when `tracking` is set (small capitals). */
function drawCentered(
  page: PDFPage,
  font: PDFFont,
  text: string,
  size: number,
  y: number,
  color: Color,
  { tracking = 0, cx = PAGE.width / 2 }: { tracking?: number; cx?: number } = {},
): number {
  const width = spacedWidth(font, text, size, tracking);
  if (tracking === 0) {
    page.drawText(text, { x: cx - width / 2, y, size, font, color });
    return width;
  }
  let x = cx - width / 2;
  for (const ch of text) {
    page.drawText(ch, { x, y, size, font, color });
    x += font.widthOfTextAtSize(ch, size) + tracking;
  }
  return width;
}

/**
 * The largest size from `max` down to `min` at which `text` fits on one line; below that the
 * text is wrapped at `min` (at most `maxLines` lines).
 */
function fitLines(
  font: PDFFont,
  text: string,
  max: number,
  min: number,
  width: number,
  maxLines: number,
): { size: number; lines: string[] } {
  for (let size = max; size >= min; size -= 1) {
    if (font.widthOfTextAtSize(text, size) <= width) return { size, lines: [text] };
  }
  return {
    size: min,
    lines: wrapText(text, maxLines, (s) => font.widthOfTextAtSize(s, min), width),
  };
}

/** Spaced capitals that fit `width`: smaller size and spacing first, then cut with "...". */
function fitSpaced(
  font: PDFFont,
  text: string,
  width: number,
): { text: string; size: number; tracking: number } {
  for (let size = 11; size >= 7; size -= 0.5) {
    for (const tracking of [size * 0.24, size * 0.12]) {
      if (spacedWidth(font, text, size, tracking) <= width) return { text, size, tracking };
    }
  }
  const [cut] = wrapText(text, 1, (s) => spacedWidth(font, s, 7, 0.8), width);
  return { text: cut ?? "", size: 7, tracking: 0.8 };
}

/** A small diamond centered on (x, y). */
function diamond(page: PDFPage, x: number, y: number, r: number, color: Color) {
  page.drawSvgPath(`M 0 ${-r} L ${r} 0 L 0 ${r} L ${-r} 0 Z`, { x, y, color });
}

/** Gold rule - diamond - gold rule, centered on (cx, y). */
function divider(page: PDFPage, cx: number, y: number, half: number) {
  page.drawLine({ start: { x: cx - half, y }, end: { x: cx - 9, y }, thickness: 0.8, color: GOLD });
  page.drawLine({ start: { x: cx + 9, y }, end: { x: cx + half, y }, thickness: 0.8, color: GOLD });
  diamond(page, cx, y, 4, GOLD);
  diamond(page, cx - half - 4, y, 1.6, GOLD);
  diamond(page, cx + half + 4, y, 1.6, GOLD);
}

/** Up to four capital initials of the organization ("Kerala Medical Education Centre" -> KMEC). */
export function organizationInitials(name: string): string {
  const skip = new Set(["of", "and", "the", "for", "&", "-"]);
  const initials = name
    .split(/\s+/)
    .filter((w) => w && !skip.has(w.toLowerCase()))
    .map((w) => [...w].find((c) => /[A-Za-z0-9]/.test(c)) ?? "")
    .join("")
    .toUpperCase();
  return initials.slice(0, 4);
}

/** The seal: a gold rosette with a teal medallion, the organization's initials inside. */
function seal(page: PDFPage, cx: number, cy: number, initials: string, fonts: Fonts) {
  // Rosette: a 32-point star behind the medallion.
  const points = 32;
  const outer = 47;
  const inner = 42;
  let path = "";
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (Math.PI * i) / points;
    path += `${i === 0 ? "M" : "L"} ${(r * Math.cos(a)).toFixed(2)} ${(r * Math.sin(a)).toFixed(2)} `;
  }
  page.drawSvgPath(`${path}Z`, { x: cx, y: cy, color: GOLD });
  page.drawCircle({ x: cx, y: cy, size: 39, color: TEAL });
  page.drawCircle({ x: cx, y: cy, size: 35, borderColor: GOLD, borderWidth: 0.9 });
  page.drawCircle({ x: cx, y: cy, size: 32.5, borderColor: GOLD_LIGHT, borderWidth: 0.4 });

  drawCentered(page, fonts.sansBold, "CERTIFIED", 5.6, cy + 14, GOLD_LIGHT, {
    tracking: 1.4,
    cx,
  });
  if (initials) {
    const fit = fitLines(fonts.serifBold, initials, 19, 11, 46, 1);
    drawCentered(page, fonts.serifBold, fit.lines[0], fit.size, cy - fit.size / 3, PAPER, { cx });
  } else {
    diamond(page, cx, cy, 7, PAPER);
  }
  diamond(page, cx - 8, cy - 18, 1.5, GOLD_LIGHT);
  diamond(page, cx, cy - 18, 1.9, GOLD_LIGHT);
  diamond(page, cx + 8, cy - 18, 1.5, GOLD_LIGHT);
}

/** A date "signature line": the value above a gold rule, a small-capital label below it. */
function signatureLine(
  page: PDFPage,
  fonts: Fonts,
  cx: number,
  y: number,
  value: string,
  label: string,
) {
  drawCentered(page, fonts.serifBold, value, 14, y + 7, INK, { cx });
  page.drawLine({
    start: { x: cx - 92, y },
    end: { x: cx + 92, y },
    thickness: 0.8,
    color: GOLD,
  });
  drawCentered(page, fonts.sans, label, 7.2, y - 13, MUTED, { tracking: 1.6, cx });
}

/** Cream page, teal frame, double gold rule and corner ornaments. */
function frame(page: PDFPage) {
  const { width: W, height: H } = PAGE;
  page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: TEAL });
  page.drawRectangle({ x: 18, y: 18, width: W - 36, height: H - 36, color: PAPER });
  page.drawRectangle({
    x: 28,
    y: 28,
    width: W - 56,
    height: H - 56,
    borderColor: GOLD,
    borderWidth: 1.4,
  });
  page.drawRectangle({
    x: 33,
    y: 33,
    width: W - 66,
    height: H - 66,
    borderColor: GOLD,
    borderWidth: 0.5,
  });
  // Corner ornaments: a gold diamond with short rules along both edges.
  for (const [x, y, dx, dy] of [
    [33, 33, 1, 1],
    [W - 33, 33, -1, 1],
    [33, H - 33, 1, -1],
    [W - 33, H - 33, -1, -1],
  ] as const) {
    page.drawRectangle({ x: x - 7, y: y - 7, width: 14, height: 14, color: PAPER });
    diamond(page, x, y, 6, GOLD);
    diamond(page, x, y, 2.4, PAPER);
    page.drawLine({
      start: { x: x + dx * 12, y: y + dy * 9 },
      end: { x: x + dx * 52, y: y + dy * 9 },
      thickness: 0.6,
      color: GOLD,
    });
    page.drawLine({
      start: { x: x + dx * 9, y: y + dy * 12 },
      end: { x: x + dx * 9, y: y + dy * 52 },
      thickness: 0.6,
      color: GOLD,
    });
  }
}

interface Fonts {
  sans: PDFFont;
  sansBold: PDFFont;
  serif: PDFFont;
  serifBold: PDFFont;
  serifItalic: PDFFont;
  serifBoldItalic: PDFFont;
}

// ---------------------------------------------------------------------------- the document

export async function renderCertificatePdf(input: CertificatePdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const fonts: Fonts = {
    sans: await doc.embedFont(StandardFonts.Helvetica),
    sansBold: await doc.embedFont(StandardFonts.HelveticaBold),
    serif: await doc.embedFont(StandardFonts.TimesRoman),
    serifBold: await doc.embedFont(StandardFonts.TimesRomanBold),
    serifItalic: await doc.embedFont(StandardFonts.TimesRomanItalic),
    serifBoldItalic: await doc.embedFont(StandardFonts.TimesRomanBoldItalic),
  };
  // Every standard font here uses the same WinAnsi character set.
  const charset = new Set(fonts.sans.getCharacterSet());
  const text = (s: string) => toFontText(s, charset);

  const number = text(input.number);
  const title = text(input.title) || "Certificate";
  const holder = text(input.holderName) || "Name not recorded";
  const organization = text(input.organizationName) || "-";
  const cx = PAGE.width / 2;
  const lineWidth = PAGE.width - 2 * MARGIN - 60;

  doc.setTitle(`Certificate ${number}`);
  doc.setSubject(title);
  doc.setAuthor(organization);
  doc.setCreator("CredentialTrack");
  doc.setProducer("CredentialTrack");
  doc.setCreationDate(input.issuedAt);
  doc.setModificationDate(input.issuedAt);

  const page = doc.addPage([PAGE.width, PAGE.height]);
  frame(page);

  // Issuer, in spaced capitals.
  const headerY = PAGE.height - 92;
  const header = fitSpaced(fonts.sansBold, organization.toUpperCase(), lineWidth - 100);
  drawCentered(page, fonts.sansBold, header.text, header.size, headerY, TEAL, {
    tracking: header.tracking,
  });

  // The middle block (title, holder, statement) is centered between the header and the dates;
  // spare room widens its gaps a little.
  const t = fitLines(fonts.serifBold, title, 38, 24, lineWidth, 2);
  const h = fitLines(fonts.serifBoldItalic, holder, 40, 24, lineWidth - 80, 2);
  const baseY = 132;
  const top = headerY - 22;
  const bottom = baseY + 62;
  const fixed =
    t.size * 0.72 + t.lines.length * t.size * 1.1 + 80 + (h.lines.length - 1) * h.size * 1.05 + 59;
  const spare = Math.max(0, top - bottom - fixed);
  const grow = Math.min(spare / 3, 14);
  let y = top - (spare - grow * 3) / 2 - t.size * 0.72;
  for (const line of t.lines) {
    drawCentered(page, fonts.serifBold, line, t.size, y, TEAL);
    y -= t.size * 1.1;
  }
  divider(page, cx, y + t.size * 1.1 - 22, 70);

  // Holder.
  y -= 30 + grow;
  drawCentered(page, fonts.serifItalic, "This is to certify that", 15, y, MUTED);
  y -= 50 + grow;
  for (const line of h.lines) {
    drawCentered(page, fonts.serifBoldItalic, line, h.size, y, INK);
    y -= h.size * 1.05;
  }
  const nameWidth = Math.max(
    ...h.lines.map((l) => fonts.serifBoldItalic.widthOfTextAtSize(l, h.size)),
  );
  const half = Math.min(lineWidth / 2, Math.max(150, nameWidth / 2 + 30));
  const ruleY = y + h.size * 1.05 - 12;
  page.drawLine({
    start: { x: cx - half, y: ruleY },
    end: { x: cx + half, y: ruleY },
    thickness: 0.8,
    color: GOLD,
  });

  // Statement.
  y = ruleY - 28 - grow;
  drawCentered(
    page,
    fonts.serif,
    "has successfully met all the requirements for this certificate,",
    14,
    y,
    MUTED,
  );
  y -= 19;
  const issued = fitLines(fonts.serifBold, organization, 15, 11, lineWidth - 160, 1);
  const prefix = "awarded by ";
  const prefixWidth = fonts.serif.widthOfTextAtSize(prefix, 14);
  const issuerWidth = fonts.serifBold.widthOfTextAtSize(issued.lines[0], issued.size);
  const startX = cx - (prefixWidth + issuerWidth) / 2;
  page.drawText(prefix, { x: startX, y, size: 14, font: fonts.serif, color: MUTED });
  page.drawText(issued.lines[0], {
    x: startX + prefixWidth,
    y,
    size: issued.size,
    font: fonts.serifBold,
    color: INK,
  });

  // Dates either side of the seal.
  signatureLine(page, fonts, 205, baseY, pdfDate(input.issuedAt), "DATE OF ISSUE");
  signatureLine(
    page,
    fonts,
    PAGE.width - 205,
    baseY,
    input.expiresAt ? pdfDate(input.expiresAt) : "Does not expire",
    "VALID UNTIL",
  );
  seal(page, cx, baseY + 4, organizationInitials(organization), fonts);

  // Footer: number, code and the verification link.
  const footerY = 66;
  const left = `Certificate no.  ${number}`;
  const right = `Verification code  ${text(input.verificationCode)}`;
  const gap = 26;
  const lw = fonts.sans.widthOfTextAtSize(left, 8);
  const rw = fonts.sans.widthOfTextAtSize(right, 8);
  const fx = cx - (lw + gap + rw) / 2;
  page.drawText(left, { x: fx, y: footerY, size: 8, font: fonts.sans, color: MUTED });
  diamond(page, fx + lw + gap / 2, footerY + 2.8, 1.8, GOLD);
  page.drawText(right, {
    x: fx + lw + gap,
    y: footerY,
    size: 8,
    font: fonts.sans,
    color: MUTED,
  });
  const verify = "Check the current status of this certificate at ";
  const url = text(input.verificationUrl);
  const vw = fonts.sans.widthOfTextAtSize(verify, 8);
  const uw = fonts.sansBold.widthOfTextAtSize(url, 8);
  if (vw + uw <= lineWidth + 60) {
    const vx = cx - (vw + uw) / 2;
    page.drawText(verify, { x: vx, y: footerY - 13, size: 8, font: fonts.sans, color: MUTED });
    page.drawText(url, {
      x: vx + vw,
      y: footerY - 13,
      size: 8,
      font: fonts.sansBold,
      color: TEAL,
    });
  } else {
    drawCentered(page, fonts.sans, verify.trim(), 8, footerY - 13, MUTED);
    const urlLines = wrapText(url, 2, (s) => fonts.sansBold.widthOfTextAtSize(s, 7.5), lineWidth);
    let uy = footerY - 24;
    for (const line of urlLines) {
      drawCentered(page, fonts.sansBold, line, 7.5, uy, TEAL);
      uy -= 9.5;
    }
  }

  return doc.save({ useObjectStreams: false });
}
