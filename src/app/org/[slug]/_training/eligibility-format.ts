import type { Eligibility, EligibilityItem } from "@/server/training/eligibility";
import type { RequirementInfo } from "@/server/training/progress";
import { days } from "./progress-format";

/**
 * Eligibility explanations (Stage 11.5). Wording ONLY: the verdict and every met/not-met comes
 * from PostgreSQL (app.evaluate_eligibility); the numbers shown are the database's exact values.
 * Nothing here decides eligibility.
 */

const DAY = 24 * 60 * 60 * 1000;

export type EligibilityTone = "eligible" | "not-eligible" | "unconfirmed";

export interface EligibilityHeadline {
  tone: EligibilityTone;
  title: string;
  detail: string;
}

export interface ChecklistItem {
  requirementId: string;
  kind: EligibilityItem["kind"];
  name: string;
  current: string;
  required: string;
  met: boolean;
  explanation: string;
}

/** The overall line: the database's decision, or "could not be confirmed" on a mismatch. */
export function eligibilityHeadline(e: Eligibility | null): EligibilityHeadline {
  if (!e) {
    return { tone: "unconfirmed", title: "Eligibility unavailable", detail: "" };
  }
  if (!e.consistent) {
    return {
      tone: "unconfirmed",
      title: "Eligibility could not be confirmed",
      detail:
        "The automatic check found a disagreement and has been logged. Please contact an administrator.",
    };
  }
  const { evaluation: ev } = e;
  const met = ev.items.filter((i) => i.met).length;
  switch (ev.reason) {
    case "eligible":
      return { tone: "eligible", title: "Eligible", detail: "All requirements are met." };
    case "withdrawn":
      return {
        tone: "not-eligible",
        title: "Not eligible",
        detail: "Enrollment withdrawn — not eligible.",
      };
    case "no_requirements":
      return {
        tone: "not-eligible",
        title: "Not eligible",
        detail: "No requirements are configured for this program yet.",
      };
    case "requirements_not_met":
      return {
        tone: "not-eligible",
        title: "Not eligible",
        detail: `${met} of ${ev.items.length} requirements met.`,
      };
  }
}

function name(kind: EligibilityItem["kind"], r: RequirementInfo | undefined) {
  switch (kind) {
    // Retired kinds (training hours): archived, so never evaluated - a safe label just in case.
    case "min_hours":
    case "category_hours":
      return "Training hours (no longer used)";
    case "pass_assessment":
      return r?.assessment
        ? `Assessment: ${r.assessment.title || "(assessment)"}`
        : "Trainer's assessment";
    case "course":
      return `Course: ${r?.course?.name || "(course)"}`;
    case "module":
      return `Module: ${r?.module?.name || "(module)"}${r?.course?.name ? ` (${r.course.name})` : ""}`;
    case "minimum_programme_duration":
      return "Time enrolled";
  }
}

/** One checklist line from the database's values. */
export function explainItem(item: EligibilityItem, r?: RequirementInfo): ChecklistItem {
  const base = {
    requirementId: item.requirementId,
    kind: item.kind,
    name: name(item.kind, r),
    met: item.met,
  };
  switch (item.kind) {
    case "min_hours":
    case "category_hours":
      return {
        ...base,
        current: "—",
        required: "—",
        explanation: "Training hours are no longer used.",
      };
    case "pass_assessment":
      return {
        ...base,
        current: item.met ? "Passed" : "Not passed",
        required: "Pass",
        explanation: item.met
          ? "Passed."
          : "Not passed yet — the trainer's assessment must be passed.",
      };
    case "course":
    case "module":
      return {
        ...base,
        current: item.met ? "Completed" : "Pending",
        required: "Completed",
        explanation: item.met
          ? "Completed."
          : `Pending — completed automatically when all its materials are done (a practical session is recorded by your trainer).`,
      };
    case "minimum_programme_duration": {
      const elapsed = Math.floor(item.current / DAY);
      const required = Math.round(item.required / DAY);
      return {
        ...base,
        current: days(elapsed),
        required: days(required),
        explanation: item.met
          ? `Enrolled for ${elapsed} of ${days(required)}.`
          : `Enrolled for ${elapsed} of ${days(required)} — ${days(Math.max(required - elapsed, 1))} to go.`,
      };
    }
  }
}

/**
 * The checklist: every requirement the DATABASE evaluated, in the order of the programme's
 * requirement list (names from it); nothing else.
 */
export function eligibilityChecklist(
  e: Eligibility,
  requirements: readonly RequirementInfo[],
): ChecklistItem[] {
  const order = new Map(requirements.map((r, i) => [r.id, i]));
  return [...e.evaluation.items]
    .sort(
      (a, b) => (order.get(a.requirementId) ?? Infinity) - (order.get(b.requirementId) ?? Infinity),
    )
    .map((item) =>
      explainItem(
        item,
        requirements.find((r) => r.id === item.requirementId),
      ),
    );
}
