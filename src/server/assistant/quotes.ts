/**
 * The check of the quotes (Stage 14.5). The model must name a source and an exact quote for every
 * statement. Only a quote that really stands in THAT source counts. One bad statement rejects the
 * whole answer: half of an instruction can be worse than none.
 */
export interface Statement {
  text: string;
  source: string;
  quote: string;
}

const MIN_QUOTE_CHARACTERS = 12;

/** Same words, whatever the spacing, kind of quotation mark or dash. Nothing else is forgiven. */
export const comparable = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Every number as written, e.g. "20", "0.5", "1,000". */
const numbers = (text: string) => text.match(/\d+(?:[.,]\d+)*/g) ?? [];

const isWordCharacter = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Does the quote stand in the text, starting and ending at whole words? */
function contains(text: string, quote: string): boolean {
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    const before = isWordCharacter(quote[0]) && isWordCharacter(text[at - 1]);
    const after =
      isWordCharacter(quote[quote.length - 1]) && isWordCharacter(text[at + quote.length]);
    if (!before && !after) return true;
  }
  return false;
}

/**
 * True only if every statement has a real quote from its own source, and every number in the
 * statement also stands in its quote (a wrong dose or time is the most dangerous mistake).
 */
export function statementsSupported(
  statements: readonly Statement[],
  sources: ReadonlyMap<string, string>,
): boolean {
  return (
    statements.length > 0 &&
    statements.every(({ text, source, quote }) => {
      const content = sources.get(source);
      const wanted = comparable(quote);
      if (content === undefined || wanted.length < MIN_QUOTE_CHARACTERS) return false;
      if (!contains(comparable(content), wanted)) return false;
      const quoted = new Set(numbers(wanted));
      return numbers(comparable(text)).every((n) => quoted.has(n));
    })
  );
}
