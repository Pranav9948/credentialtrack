/** Display helpers for the integrations pages (times in UTC, like the certificate pages). */
const timeFormat = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

export function formatTime(value: Date | null | undefined): string {
  return value ? `${timeFormat.format(value)} UTC` : "—";
}
