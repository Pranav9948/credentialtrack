import type { TrainingFormState } from "./actions";

/**
 * Stage 10.8: what the submit button of an ActionForm shows - kept as a plain function so the rule
 * can be unit tested without a browser.
 *
 * - While the Server Action runs: disabled, "Working…" (a second click cannot send it again).
 * - After a SUCCESS with lockAfterSuccess (approve / reject / revoke): stays disabled, "Done", so
 *   the same decision cannot be sent twice before the page refreshes.
 * - After an ERROR: enabled again with the normal label - the user may correct and retry.
 *
 * This is convenience only: the server and the database refuse a second decision on their own.
 */
export function submitButtonState(
  state: Pick<TrainingFormState, "status">,
  pending: boolean,
  lockAfterSuccess: boolean,
  submitLabel: string,
): { disabled: boolean; label: string } {
  if (pending) return { disabled: true, label: "Working…" };
  if (lockAfterSuccess && state.status === "success") return { disabled: true, label: "Done" };
  return { disabled: false, label: submitLabel };
}
