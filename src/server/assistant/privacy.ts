import { COMMON_WORDS, GRAMMAR_WORDS } from "./common-words";

/**
 * Privacy screening of a learner's question (Stage 14, decision A4). THE LEARNER'S SENTENCE IS NEVER
 * SENT TO THE MODEL, also when it passes:
 *
 *   1. screenQuestion    refuses by fixed patterns and by form: it must be a short question
 *   2. searchWords       our database gets single words in alphabetical order, not the sentence
 *   3. releaseQuestion   refuses unless EVERY word is an everyday word or stands in the approved
 *                        text that was found. Then it builds a NEW sentence for the model, only from
 *                        fixed grammar words (GRAMMAR_WORDS) and words COPIED FROM THE APPROVED TEXT.
 *                        Everything else is left out.
 *
 * So the model can only receive words that staff approved, and grammar. What can still go wrong: the
 * COMBINATION of such words. "does Parkinson have tremor" may be about the illness or, if the
 * text also has the name of a person, about that person.
 *
 * THIS IS NO GUARANTEE. Docs: docs/stage-14-question-privacy.md.
 *
 * Never log a question, a Draft, the search words, or the words of a refusal.
 */
export type PrivacyReason = "personal_data" | "confidential" | "secret" | "not_checkable";

declare const draft: unique symbol;
declare const safe: unique symbol;
/** Passed step 1. Still the learner's words: for this module and the fixed rules only. */
export type Draft = string & { readonly [draft]: true };
/** Built by releaseQuestion. Only this module creates it, and the model accepts nothing else. */
export type SafeQuestion = string & { readonly [safe]: true };

export type Screened = { ok: true; question: Draft } | { ok: false; reason: PrivacyReason };
export type Released =
  | { ok: true; question: SafeQuestion; leftOut: string[] }
  | { ok: false; reason: PrivacyReason; words: string[] };

/** Short questions only: a long text is usually a story about somebody. */
export const MAX_CHARACTERS = 300;
export const MAX_WORDS = 40;
const MAX_SENTENCES = 2;

const PERSON =
  "(?:patient|client|resident|mother|mum|mom|father|dad|parent|son|daughter|child|kid|baby|wife|husband|partner|friend|colleague|coworker|neighbou?r|grandmother|grandfather|grandma|grandpa|nan|brother|sister|aunt|uncle|cousin|boss|manager|supervisor|trainer|teacher|student|learner|nurse|doctor|carer|worker|gentleman|lady|man|woman|boy|girl|guy)s?";
const HEALTH =
  "(?:allerg\\w+|diagnos\\w+|pregnan\\w+|positive|infected|ill|sick|unwell|depress\\w+|anxi\\w+|disab\\w+|diabet\\w+|asthma\\w*|epilep\\w+|hiv|cancer|medication|tablets|surgery|injur\\w+|suffer\\w*)";

const PERSONAL: readonly RegExp[] = [
  /\S@\S/,
  // A date, an age, a long number, a place in a hospital.
  /\b\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\b/,
  /\b\d{1,3}[ -]?(?:years?|yrs?|months?|mths?|weeks?|days?)[ -](?:old|of age)\b/i,
  /\b\d{1,3} ?(?:y\/?o|yrs? old)\b|\baged? \d/i,
  /\d(?:[ ().-]{0,2}\d){5,}/,
  /\b(?:room|bed|ward|bay|unit|cubicle|apartment|flat) ?(?:no\.? ?|number )?\d/i,
  // One particular person, or one particular event.
  /\b(?:he|she|him|her|hers|his|himself|herself|he's|she's)\b/i,
  new RegExp(`\\b(?:my|our|his|her|their) (?:[\\w'-]+ ){0,2}${PERSON}\\b`, "i"),
  new RegExp(
    `\\b(?:this|that) (?:[\\w'-]+ )?${PERSON} (?:is|was|has|had|who|with|in|from)\\b`,
    "i",
  ),
  new RegExp(
    `\\b(?:i|we) (?:have|had|saw|met|know|knew|treated|visited|cared for|looked after) (?:an? |the |two |this |that )?(?:[\\w'-]+ ){0,2}${PERSON}\\b`,
    "i",
  ),
  /\b(?:yesterday|tonight|last (?:night|week|month|year|shift)|this (?:morning|afternoon|evening))\b/i,
  // "the resident who ...", "why did the manager ...": one particular person, also without a name.
  new RegExp(`\\bthe (?:[\\w'-]+ )?${PERSON} (?:who|whose|that)\\b`, "i"),
  new RegExp(
    `\\b(?:who(?: is|'s| was)|why (?:is|does)|did|has|had|was) the (?:[\\w'-]+ )?${PERSON}\\b`,
    "i",
  ),
  // "does will ...": two such words together are a name, not English.
  /\b(?:is|are|was|does|do|did|has|have|had|can|could|should|must) (?:will|may|mark|grace|rose|hope|faith|joy|bill|frank|jack|sue|pat|art)\b/i,
  /\b(?:a|the|one of the) (?:patient|client|resident|lady|man|woman|boy|girl)s? (?:called|named|told|said|asked me|i (?:know|met|saw))\b/i,
  // The person asking.
  /\bmy (?:\w+ )?(?:name|address|phone|mobile|email|e-mail|birthday|age|number|health|illness|condition|history|salary|id)\b/i,
  /\bi(?:'m| am) (?:called|named|from|living)\b|\bi (?:live|work) (?:in|at|for|with)\b/i,
  new RegExp(`\\bi(?:'m|'ve| am| was| have| had| got| feel)\\b[^.?!]{0,40}\\b${HEALTH}\\b`, "i"),
  new RegExp(`\\bmy (?:[\\w'-]+ )?${HEALTH}\\b`, "i"),
];

const SECRET: readonly RegExp[] = [
  /\b(?:password|passwort|passcode|passphrase|pwd|pin|pin code|token|api ?key|access key|secret(?: key)?|private key|log ?in|user ?name|credentials?|access code|door code)\b ?(?:is|are|was|=|:|-)/i,
  /\b(?:my|our|the) (?:\w+ )?(?:password|passcode|passphrase|pwd|pin|api ?key|access key|private key|access code|door code)\b/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{8,}|-{3,} ?BEGIN\b|\beyJ[\w-]{8,}|\bbearer \S{8,}|\b(?:sk|pk|ghp|xox[a-z])[-_]\w{6,}/i,
  // Letters and digits mixed in one long word.
  /(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{10,}/i,
];

const CONFIDENTIAL: readonly RegExp[] = [
  // News and plans.
  /\bnext (?:week|month|year|quarter|shift)\b/i,
  /\b(?:we|they|staff|management|the (?:company|hospital|clinic|team|board)) (?:will|are going to|is going to|plans? to|wants? to|decided)\b/i,
  /\b(?:my|our) (?:[\w'-]+ ){0,2}(?:customers?|suppliers?|company|employer|contracts?|invoices?|budget|revenue|salar(?:y|ies)|lawsuit|complaints?|incidents?)\b/i,
  /\b(?:strictly |highly )?(?:confidential|internal)(?:ly)?(?: information)? ?:/i,
  /\b(?:commercial[ -]in[ -]confidence|trade secret|do not (?:share|tell)|don't (?:share|tell)|between us)\b/i,
];

/** One writing for the same text, so that a special letter cannot hide something. */
const normalized = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[‘’‚′`´]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

const GREETING = /^(?:(?:hello|hi|please|thanks|thank you|ok|okay)\b[ ,!.]*)+/i;
const ASKS =
  /^(?:what|which|why|how|when|where|who|whose|is|are|am|do|does|did|can|could|should|shall|must|may|might|would|will|has|have|had|was|were|explain|describe|define|list|compare|summari[sz]e|tell me|show me|give me)\b|^(?:in|at|for|on|to|from|with|by|of|under|during) (?:what|which|whom|how)\b/i;
const CONDITION =
  /^(?:if|before|after|during|while|without)\b.*\b(?:what|which|why|how|when|where|who)\b/i;
/** Every sentence must ask something. A statement is usually news or a story. */
const isQuestion = (sentence: string) => {
  const rest = sentence.trim().replace(GREETING, "");
  return rest === "" || ASKS.test(rest) || CONDITION.test(rest);
};

/** Latin letters, digits and plain punctuation. Links, code, emoji and hidden signs are out. */
const ALLOWED = /^[\p{Script=Latin}\d ?!.,;:'"()/%&+°-]+$/u;
const WORD = /[\p{L}\p{N}]+(?:['.,][\p{L}\p{N}]+)*/gu;

/** "don't" -> "do not": a "not" must never get lost on the way. */
const expanded = (text: string) =>
  text
    .replace(/\bcan't\b/gi, "can not")
    .replace(/\bwon't\b/gi, "will not")
    .replace(/n't\b/gi, " not")
    .replace(/\bcannot\b/gi, "can not")
    .replace(/'m\b/gi, " am")
    .replace(/'re\b/gi, " are")
    .replace(/'ve\b/gi, " have")
    .replace(/'ll\b/gi, " will")
    .replace(/\b(what|how|who|where|when|it|that|there|here)'s\b/gi, "$1 is");

export function screenQuestion(raw: string): Screened {
  const refuse = (reason: PrivacyReason): Screened => ({ ok: false, reason });
  // Before the patterns, so that they never work on a huge text.
  if (raw.length > 2 * MAX_CHARACTERS) return refuse("not_checkable");
  const text = normalized(raw);
  const matches = (patterns: readonly RegExp[]) => patterns.some((p) => p.test(text));
  if (matches(SECRET)) return refuse("secret");
  if (matches(PERSONAL)) return refuse("personal_data");
  if (matches(CONFIDENTIAL)) return refuse("confidential");

  const words = text.match(WORD) ?? [];
  const sentences = text.split(/[.?!]+(?:\s|$)/).filter((s) => s.trim() !== "");
  if (
    words.length === 0 ||
    words.length > MAX_WORDS ||
    text.length > MAX_CHARACTERS ||
    sentences.length > MAX_SENTENCES ||
    !sentences.every(isQuestion) ||
    !ALLOWED.test(text) ||
    // "j o h n"
    /(?:\b\p{L}\b[ .,-]*){3}/u.test(text)
  ) {
    return refuse("not_checkable");
  }
  return { ok: true, question: expanded(text) as Draft };
}

/** "washing" -> "wash", "wash(e)", ... Only regular endings. */
function baseForms(word: string): string[] {
  const forms = [word];
  const cut = (ending: string, ...instead: string[]) => {
    const stem = word.slice(0, -ending.length);
    if (word.endsWith(ending) && stem.length >= 3) forms.push(...instead.map((i) => stem + i));
  };
  cut("'s", "");
  cut("s", "");
  cut("es", "");
  cut("ies", "y");
  cut("ed", "", "e");
  cut("ing", "", "e");
  return forms;
}

/** For the search in our own database: no sentence, no order, no grammar words. "": nothing to find. */
export const searchWords = (question: Draft): string =>
  [...new Set((question.match(WORD) ?? []).map((w) => w.toLowerCase()))]
    .filter((w) => !GRAMMAR_WORDS.has(w))
    .sort()
    .join(" ");

/** The words of the approved text: how they are written there, and which stand side by side. */
function vocabulary(texts: readonly string[]) {
  const exact = new Map<string, string>();
  const bases = new Map<string, string>();
  const pairs = new Set<string>();
  for (const text of texts.map(normalized)) {
    let before: RegExpExecArray | undefined;
    for (const m of text.matchAll(WORD)) {
      const lower = m[0].toLowerCase();
      // "hands" wins over "Hands": a word that is also written small is no name.
      if (!exact.has(lower) || m[0] === lower) exact.set(lower, m[0]);
      if (before && text.slice(before.index + before[0].length, m.index) === " ") {
        pairs.add(`${before[0].toLowerCase()} ${lower}`);
      }
      before = m;
    }
  }
  for (const [lower, written] of exact) {
    for (const base of baseForms(lower)) if (!bases.has(base)) bases.set(base, written);
  }
  const find = (word: string) => {
    const lower = word.toLowerCase();
    if (exact.has(lower)) return exact.get(lower);
    // A number or a single letter has no other forms.
    if (/\d/.test(lower) || lower.length === 1) return undefined;
    for (const base of baseForms(lower)) if (bases.has(base)) return bases.get(base);
    return undefined;
  };
  return { find, pairs };
}

/** "What is dettol?" tells nothing about anybody. */
const DEFINITION =
  /^(?:what (?:is|are|does)|define|explain)(?: an?| the)? [\p{L}'-]+(?: mean)?\??$/iu;
/** "PPE", "WHO": an abbreviation, not a name. */
const ABBREVIATION = /^\p{Lu}{2,4}$/u;

/** `texts`: the approved pieces found for this question, as stored. Never titles or file names. */
export function releaseQuestion(question: Draft, texts: readonly string[]): Released {
  const { find, pairs } = vocabulary(texts);
  const tokens = [...question.matchAll(WORD)].map((m) => ({
    word: m[0],
    lower: m[0].toLowerCase(),
    startsSentence: /(?:^|[.?!] )["'(]*$/.test(question.slice(0, m.index)),
  }));

  /** A neighbour that makes a term of the word. "Elena Fischer": two such words are a name. */
  const isTerm = (word: string) => {
    const written = find(word);
    if (word === "" || GRAMMAR_WORDS.has(word) || written === undefined) return false;
    return (
      !/^\p{Lu}/u.test(written) ||
      written.length === 1 ||
      ABBREVIATION.test(written) ||
      COMMON_WORDS.has(word)
    );
  };
  const isKnown = ({ word, lower, startsSentence }: (typeof tokens)[number], i: number) => {
    const written = find(word);
    const everyday = !/\d/.test(word) && baseForms(lower).some((f) => COMMON_WORDS.has(f));
    if (written === undefined) {
      if (!everyday) return false;
      // A capital letter inside a sentence is usually a name.
      return (
        /^I(?:'|$)/.test(word) || (startsSentence ? !/^\p{Lu}{2}/u.test(word) : word === lower)
      );
    }
    if (everyday) {
      return word === lower || startsSentence || word === written || /^I(?:'|$)/.test(word);
    }
    // The text writes it with a capital only: an illness, a product or a PERSON. Allowed only next to
    // the same word as in the text ("Parkinson disease"), or if just its meaning is asked.
    if (/^\p{Lu}/u.test(written) && !ABBREVIATION.test(written)) {
      const [left, right] = [tokens[i - 1]?.lower ?? "", tokens[i + 1]?.lower ?? ""];
      const sideBySide =
        ((isTerm(left) || (lower.length === 1 && left !== "" && !GRAMMAR_WORDS.has(left))) &&
          pairs.has(`${left} ${lower}`)) ||
        (isTerm(right) && pairs.has(`${lower} ${right}`));
      return sideBySide || DEFINITION.test(question);
    }
    return true;
  };

  const unknown = tokens.filter((t, i) => !isKnown(t, i)).map((t) => t.word);
  if (unknown.length > 0) {
    return { ok: false, reason: "not_checkable", words: [...new Set(unknown)] };
  }

  const sent: string[] = [];
  const leftOut: string[] = [];
  let content = 0;
  for (const { word, lower } of tokens) {
    const written = find(word);
    if (GRAMMAR_WORDS.has(lower)) sent.push(lower);
    else if (written !== undefined) {
      // Small letters for everyday words: "Wash" from the start of a sentence is just "wash".
      const low = written.toLowerCase();
      sent.push(COMMON_WORDS.has(low) ? low : written);
      content++;
    } else leftOut.push(lower);
  }
  if (content === 0) return { ok: false, reason: "not_checkable", words: [] };
  return {
    ok: true,
    question: `${sent.join(" ")}?` as SafeQuestion,
    leftOut: [...new Set(leftOut)],
  };
}
