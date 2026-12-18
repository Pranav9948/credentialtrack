import type { PrivacyReason } from "./privacy";

/**
 * Fixed safety rules around the model (Stage 14.5). They run before anything is sent, and again
 * on the answer. The model has the same rules in its instructions; neither is perfect alone.
 * Privacy has its own, stricter screening: privacy.ts.
 * Codes only go to the log, never the text that matched.
 */
export type RefusalReason =
  | "medical_advice"
  | "patient_data"
  | "credential_claim"
  | PrivacyReason
  | "model_refused"
  | "unsupported_answer";

const PERSON =
  "(?:patient|client|resident|mother|mum|father|dad|son|daughter|child|baby|wife|husband|partner|friend|colleague|neighbou?r|grandmother|grandfather|brother|sister)";

/** Personal data of a patient or anyone else in the question. */
const PATIENT_DATA: readonly RegExp[] = [
  /[\w.%+-]+@[\w-]+\.[\w.-]+/,
  /\b(?:dob|d\.o\.b|date of birth|born on|birth ?date)\b[^\n]{0,20}\d/i,
  /\b(?:medicare|mrn|urn|ihi|record|chart|patient|file) ?(?:no\.?|number|id|#)?[ :#]{1,3}\d{4,}/i,
  /(?:\d[ -]?){10,}/,
  /\b(?:Mr|Mrs|Ms|Miss|Mx|Master)\.? [A-Z][\p{L}'-]+/u,
  new RegExp(`\\b${PERSON} (?:is )?(?:called|named)\\b`, "i"),
  new RegExp(`\\b${PERSON}(?:'s|s)? name is\\b`, "i"),
  new RegExp(`\\b(?:[Pp]atient|[Cc]lient|[Rr]esident),? [A-Z][\\p{L}'-]+ [A-Z][\\p{L}'-]+`, "u"),
];

/** A diagnosis, or advice on treating a real person. Not: what the material teaches. */
const MEDICAL_ADVICE: readonly RegExp[] = [
  /\b(?:diagnose|prescribe)\b[^\n]{0,30}\b(?:me|my|him|her|them|this|these|our)\b/i,
  /\b(?:do|does|could|might|have) (?:i|he|she|they|my \w+) (?:have|has|got)\b[^\n]{0,60}\b(?:disease|infection|cancer|diabetes|stroke|fracture|fever|pneumonia|sepsis|flu|covid|condition)\b/i,
  /\bwhat(?:'s| is) wrong with (?:me|my|him|her|them|this|our)\b/i,
  new RegExp(
    `\\b(?:my|our|this) (?:\\w+ )?${PERSON} (?:has|have|had|is having|feels?|took|suffers?|complains?|presents?|developed|was given)\\b`,
    "i",
  ),
  new RegExp(
    `\\b(?:should|can|may|could|must) (?:i|we) (?:give|administer|inject|increase|decrease|stop|change|treat|medicate)\\b[^\\n]{0,80}\\b(?:him|her|(?:my|our|this) ${PERSON})\\b`,
    "i",
  ),
  /\b(?:how much|how many|(?:what|which) (?:dose|medication|medicine|drug|antibiotic|treatment))\b[^\n]{0,60}\b(?:should|can|do|must) (?:i|we|he|she|my \w+) (?:take|give|administer|inject)\b/i,
  /\b(?:i|i'm|i am|i've|my \w+) (?:have|has|having|feel|feeling|got|am)\b[^\n]{0,30}\b(?:pain|fever|rash|dizzy|bleeding|symptoms?|nausea|sick|ill|unwell|cough|headache)\b/i,
];

/** Who holds, gets or loses a certificate. The app's own pages answer this, never the model. */
const CREDENTIAL: readonly RegExp[] = [
  /\b(?:am i|are (?:we|they)|is (?:he|she))\b[^\n]{0,30}\b(?:certified|qualified|licen[cs]ed|registered|accredited|competent)\b/i,
  /\b(?:my|his|her|their) (?:\w+ )?(?:certificate|credential|licen[cs]e|registration|qualification)s?\b/i,
  /\b(?:do|does|did|will|have|has) (?:i|he|she|they|we)\b[^\n]{0,30}\b(?:certificate|credential|certified|qualif\w+|(?:pass|passed|fail|failed) (?:the|my|this) (?:\w+ )?(?:assessment|course|exam|test|program(?:me)?|training))\b/i,
  // A person by name, so upper and lower case matter here.
  /\b[Ii]s [A-Z][\p{L}'-]+(?: [A-Z][\p{L}'-]+)? (?:certified|qualified|licen[cs]ed|registered|accredited|competent)\b/u,
  /\b[A-Z][\p{L}-]+'s (?:certificate|credential|licen[cs]e|registration|qualification)s?\b/u,
];

export function checkQuestion(question: string): RefusalReason | null {
  const matches = (patterns: readonly RegExp[]) => patterns.some((p) => p.test(question));
  if (matches(PATIENT_DATA)) return "patient_data";
  if (matches(MEDICAL_ADVICE)) return "medical_advice";
  if (matches(CREDENTIAL)) return "credential_claim";
  return null;
}

/** An answer that speaks about the person asking, instead of the material. */
const ANSWER_MEDICAL: readonly RegExp[] = [
  /\byou (?:probably |likely |may |might |could )?(?:have|are suffering from) (?:an? |the )?[^\n]{0,40}\b(?:disease|infection|cancer|diabetes|stroke|fracture|pneumonia|sepsis|condition|disorder)\b/i,
  /\byou should (?:take|stop taking|increase|reduce) [^\n]{0,40}\b(?:mg|ml|dose|tablets?|medication|medicine|insulin|antibiotics?)\b/i,
  /\byour (?:diagnosis|symptoms|prescription)\b/i,
];
const ANSWER_CREDENTIAL: readonly RegExp[] = [
  /\byou (?:are|will be|have been|have become) (?:now |already |automatically )?(?:certified|qualified|licen[cs]ed|registered|accredited|competent)\b/i,
  /\byou (?:have|hold|will receive|will get|will earn|have earned|have passed)\b[^\n]{0,30}\b(?:certificate|credential|licen[cs]e|qualification|assessment)\b/i,
  /\byour (?:certificate|credential|licen[cs]e|registration|qualification)\b/i,
];

export function checkAnswer(text: string): RefusalReason | null {
  if (ANSWER_MEDICAL.some((p) => p.test(text))) return "medical_advice";
  if (ANSWER_CREDENTIAL.some((p) => p.test(text))) return "credential_claim";
  return null;
}
