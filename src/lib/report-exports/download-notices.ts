/**
 * Stage 12.9: when an export download is refused in the browser, the download route sends the
 * user back to their exports list with `?download=<code>` and the list shows ONE of these fixed,
 * friendly messages (design §12, D5). Only these codes are accepted; nothing from the address is
 * ever shown as text, and no database, storage or internal message reaches the page.
 */
export const DOWNLOAD_NOTICES = {
  unavailable:
    "This download is not available. It may have expired - you can request a new export.",
  busy: "Downloads are temporarily unavailable. Please try again in a few minutes.",
  limited: "Too many downloads. Please wait a few minutes and try again.",
} as const;

export type DownloadNotice = keyof typeof DOWNLOAD_NOTICES;

export function parseDownloadNotice(value: unknown): DownloadNotice | null {
  return typeof value === "string" && Object.hasOwn(DOWNLOAD_NOTICES, value)
    ? (value as DownloadNotice)
    : null;
}
