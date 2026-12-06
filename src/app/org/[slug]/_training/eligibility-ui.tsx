import type { Eligibility } from "@/server/training/eligibility";
import type { RequirementInfo } from "@/server/training/progress";
import { eligibilityChecklist, eligibilityHeadline } from "./eligibility-format";
import { listClass } from "./ui";

/**
 * Eligibility panel (Stage 11.5), server-rendered. Shows PostgreSQL's decision and the
 * per-requirement checklist built from the database's values; it decides nothing itself. On a
 * consistency error it shows no verdict and no checklist.
 */
const TONE = {
  eligible:
    "border-green-300 bg-green-50 text-green-900 dark:border-green-800 dark:bg-green-950 dark:text-green-100",
  "not-eligible":
    "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100",
  unconfirmed:
    "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100",
} as const;

export function EligibilityPanel({
  eligibility,
  requirements,
}: {
  eligibility: Eligibility | null;
  requirements: readonly RequirementInfo[];
}) {
  const headline = eligibilityHeadline(eligibility);
  const items =
    eligibility?.consistent === true ? eligibilityChecklist(eligibility, requirements) : [];
  return (
    <div className="flex flex-col gap-3">
      <div className={`rounded-lg border p-3 text-sm ${TONE[headline.tone]}`} role="status">
        <p className="font-semibold">{headline.title}</p>
        {headline.detail && <p>{headline.detail}</p>}
      </div>
      {items.length > 0 && (
        <ul className={listClass}>
          {items.map((i) => (
            <li
              key={i.requirementId}
              className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 p-3 text-sm"
            >
              <span className="min-w-0">
                <span aria-hidden className={i.met ? "text-green-700" : "text-zinc-400"}>
                  {i.met ? "✓" : "○"}
                </span>{" "}
                <span className="font-medium">{i.name}</span>
                <span className="sr-only">{i.met ? " (met)" : " (not met)"}</span>
              </span>
              <span className="text-zinc-600 dark:text-zinc-400">
                {i.current} / {i.required} · {i.met ? "Met" : "Not met"}
              </span>
              <span className="w-full text-xs text-zinc-500">{i.explanation}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-zinc-500">
        Checked by the database each time this page loads. Not a certificate.
      </p>
    </div>
  );
}
