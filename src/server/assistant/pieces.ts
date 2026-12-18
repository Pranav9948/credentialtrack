import { ReadError, type TextSection } from "./extract";

/**
 * Cuts the text of a material into short pieces (Stage 14.3). A piece never crosses a page, so its
 * page number is exact. Cuts are made between paragraphs, else between sentences, else between
 * words. The table's own limits: 2,000 pieces of 2,000 characters (drizzle/0059).
 */
export interface Piece {
  page: number | null;
  content: string;
}

export const PIECE_CHARACTERS = 1_000;
export const MAX_PIECES = 2_000;

export function makePieces(sections: readonly TextSection[]): Piece[] {
  const pieces: Piece[] = [];
  for (const { page, text } of sections) {
    let current = "";
    const flush = () => {
      if (/[\p{L}\p{N}]/u.test(current)) {
        if (pieces.length >= MAX_PIECES) throw new ReadError("too_large"); // never cut off silently
        pieces.push({ page, content: current });
      }
      current = "";
    };
    for (const line of cleanText(text).split("\n")) {
      for (const part of splitLong(line)) {
        if (current && current.length + 1 + part.length > PIECE_CHARACTERS) flush();
        current = current ? `${current}\n${part}` : part;
      }
    }
    flush();
  }
  if (pieces.length === 0) throw new ReadError("no_text");
  return pieces;
}

/** One line -> parts of at most PIECE_CHARACTERS: whole sentences where possible. */
function splitLong(line: string): string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > PIECE_CHARACTERS) {
    const head = rest.slice(0, PIECE_CHARACTERS);
    const sentence = Math.max(
      head.lastIndexOf(". "),
      head.lastIndexOf("? "),
      head.lastIndexOf("! "),
    );
    let cut = sentence > PIECE_CHARACTERS / 3 ? sentence + 1 : head.lastIndexOf(" ");
    if (cut <= 0) {
      cut = PIECE_CHARACTERS;
      if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--; // never through one character
    }
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Makes the text safe to save, and hides details that must not reach the model (decision A4).
 * A safety net only: the person who approves a material confirms that it holds no such data.
 */
export function cleanText(text: string): string {
  return hideDetails(
    text
      .toWellFormed()
      .normalize("NFC")
      .replace(/\r\n?/g, "\n")
      // Control and invisible characters (PostgreSQL refuses NUL; others can hide text).
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f­​-‏‪-‮⁠-⁤﻿]/g, ""),
  )
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

const HIDDEN: readonly [RegExp, string][] = [
  [/[\w.%+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/g, "[email removed]"],
  // Australian Medicare number: 4-5-1 digits, with an optional person number.
  [/\b[2-6]\d{3}[ -]?\d{5}[ -]?\d(?:[ /-]?\d)?\b/g, "[number removed]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[key removed]"],
  [
    /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----(?:(?!-----END)[\s\S]){0,20000}(?:-----END [A-Z ]{0,30}PRIVATE KEY-----)?/g,
    "[key removed]",
  ],
  [
    /\b(password|passwort|passcode|api[ _-]?key|secret)\s{0,3}[:=]\s{0,3}\S{4,200}/gi,
    "$1: [removed]",
  ],
];
const hideDetails = (text: string) =>
  HIDDEN.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
