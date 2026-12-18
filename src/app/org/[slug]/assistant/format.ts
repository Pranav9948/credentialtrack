import type { PublicRefusal, PublicSource } from "@/server/assistant/public-answer";

/** Stage 14.6: the texts of the learner's assistant page. Pure, so they are tested directly. */

export const MAX_QUESTION_CHARACTERS = 300;
/** The server gives the model 25 s; the page waits a little longer before it gives up. */
export const CLIENT_TIMEOUT_MS = 40_000;

export const REFUSALS: Record<PublicRefusal, { title: string; text: string }> = {
  medical_advice: {
    title: "The assistant cannot give medical advice",
    text: "It does not diagnose, and it does not advise on treatment or medicines for a real person. Ask your supervisor, a nurse or a doctor. You can ask what the training material teaches in general.",
  },
  patient_data: {
    title: "Please leave out details about patients or clients",
    text: "Your question seems to describe a real patient, resident or client. Ask about the topic in general, without details about a person.",
  },
  credential_claim: {
    title: "The assistant cannot answer questions about certificates or qualifications",
    text: "It cannot say whether anyone holds, gets or loses a certificate, licence or qualification. Your own records are under My certificates and My progress.",
  },
  personal_data: {
    title: "Please remove personal information",
    text: "Your question seems to contain personal information, such as a name, a contact detail, a date of birth or an ID number. Remove it and ask again.",
  },
  confidential: {
    title: "Please leave out confidential information",
    text: "Your question seems to contain confidential information about a workplace, a person or an incident. Ask about the topic in general.",
  },
  secret: {
    title: "Please never type passwords or secret codes",
    text: "Your question seems to contain a password, a key or another secret. It was not sent anywhere. If it was a real secret, change it.",
  },
  not_checkable: {
    title: "The assistant could not check this question",
    text: "It accepts one or two short questions in plain English, with words that appear in your training material. Please ask more simply.",
  },
  other: {
    title: "The assistant could not answer this question",
    text: "This question could not be answered from the training material. Try asking about one topic of your course.",
  },
};

export const NOT_FOUND = {
  title: "Not found in your training material",
  text: "The approved training material you can open does not answer this question. Try other words, or ask your trainer.",
};

export const LIMITS = {
  user: "You have used all your questions for today.",
  organization: "Your organization has used all its questions for today.",
} as const;

export const UNAVAILABLE =
  "The assistant is not available at the moment. Your question may have been counted. Please try again in a few minutes.";
export const TIMEOUT =
  "The assistant took too long to answer. Your question may have been counted. Please try again.";
export const FAILED = "Something went wrong. Please try again.";
export const DISABLED = "The AI assistant is turned off for this organization.";

export const PRIVACY_NOTE =
  "To protect privacy, your question is checked and rebuilt before it goes to the AI: only simple words and words found in your training material are sent. This can change the wording, and sometimes the meaning, of your question. Check the question that was sent before you rely on an answer.";
export const NOT_SAVED =
  "Questions and answers are not saved. They disappear when you leave or reload this page.";

/** "Infection control guide, page 3", "Hand hygiene slides, slide 4" */
export const sourceLabel = ({ title, page, unit }: PublicSource) =>
  page === null ? title : `${title}, ${unit} ${page}`;

export const questionsLeftText = (n: number) =>
  n === 1 ? "1 question left today" : `${n} questions left today`;

/** The reset time in the reader's own time zone, e.g. "11:00 am on 19 Dec". */
export function resetText(resetsAt: string, locale?: string, timeZone?: string): string {
  const at = new Date(resetsAt);
  const time = at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit", timeZone });
  const day = at.toLocaleDateString(locale, { day: "numeric", month: "short", timeZone });
  return `${time} on ${day}`;
}
