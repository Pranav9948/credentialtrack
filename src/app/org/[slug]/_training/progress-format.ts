import type { MemberRole } from "@/server/db/schema";
import type { CompletionRecord, RequirementInfo } from "@/server/training/progress";
import type { ProgressResult, RequirementProgress } from "@/server/training/progress-calc";

/**
 * Display helpers for the progress screens (Stage 8.6). Formatting ONLY - every number comes
 * from the progress loaders / calculator; nothing is calculated here.
 */

export const NO_REQUIREMENTS = "No requirements configured";
export const UNAVAILABLE = "Progress unavailable";

/** "58%", "100% · complete", "No requirements configured" or "Progress unavailable". */
export function progressLabel(progress: ProgressResult | null): string {
  if (!progress) return UNAVAILABLE;
  if (!progress.applicable || progress.percent === null) return NO_REQUIREMENTS;
  return progress.complete ? `${progress.percent}% · complete` : `${progress.percent}%`;
}

/** "1 of 3 requirements met" (or "" when not applicable). */
export function metLabel(progress: ProgressResult | null): string {
  if (!progress?.applicable) return "";
  return `${progress.metCount} of ${progress.totalCount} requirement${progress.totalCount === 1 ? "" : "s"} met`;
}

/** "1 day" / "30 days". */
export const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/** A requirement in words. */
export function requirementLabel(
  r: Pick<RequirementInfo, "kind" | "course" | "module" | "assessment" | "minDays">,
): string {
  switch (r.kind) {
    // Retired kinds (training hours): archived, so never listed - a safe label just in case.
    case "min_hours":
    case "category_hours":
      return "Training hours (no longer used)";
    case "course":
      return `Complete course: ${r.course?.name || "(course)"}`;
    case "module":
      return `Complete module: ${r.module?.name || "(module)"}${r.course?.name ? ` (${r.course.name})` : ""}`;
    case "pass_assessment":
      return r.assessment
        ? `Pass assessment: ${r.assessment.title || "(assessment)"}`
        : "Pass the trainer's assessment";
    case "minimum_programme_duration":
      return `Enrolled for at least ${days(r.minDays ?? 0)}`;
  }
}

/**
 * The status column of one requirement: "Completed", "Passed",
 * "12 of 30 days · 18 days to go", ... From the calculator's item only.
 */
export function requirementStatus(
  r: Pick<RequirementInfo, "kind">,
  item: RequirementProgress | undefined,
): string {
  if (!item) return "Not yet";
  switch (r.kind) {
    case "pass_assessment":
      return item.met ? "Passed" : "Not passed yet";
    case "minimum_programme_duration": {
      const elapsed = item.elapsedDays ?? 0;
      const required = item.requiredDays ?? 0;
      if (item.met) return `${days(elapsed)} enrolled · met`;
      const left = Math.max(required - elapsed, 1);
      return `${elapsed} of ${days(required)} · ${days(left)} to go`;
    }
    default:
      return item.met ? "Completed" : "Not yet";
  }
}

/** Why a requirement is not met yet, in one sentence for the learner (or "" when met). */
export function requirementHint(
  r: Pick<RequirementInfo, "kind">,
  item: RequirementProgress | undefined,
): string {
  if (!item || item.met) return "";
  switch (r.kind) {
    case "pass_assessment":
      return "Ask for your assessment once your courses are complete. Your trainer writes the questions and marks your answers.";
    case "minimum_programme_duration":
      return item.metAt
        ? `Counted from your enrollment date; met on ${item.metAt.toISOString().slice(0, 10)} (UTC).`
        : "Counted from your enrollment date.";
    default:
      return "";
  }
}

/** The course/module a completion refers to, named from the program's requirements if listed. */
export function completionTarget(
  c: Pick<CompletionRecord, "kind" | "courseId" | "moduleId">,
  requirements: readonly RequirementInfo[],
): string {
  if (c.kind === "module") {
    const req = requirements.find((r) => r.module?.id === c.moduleId);
    return req?.module?.name ? `Module: ${req.module.name}` : "Module (no longer required)";
  }
  const req = requirements.find((r) => r.kind === "course" && r.course?.id === c.courseId);
  return req?.course?.name ? `Course: ${req.course.name}` : "Course (no longer required)";
}

/**
 * Show "Mark complete" / "Revoke"? Mirrors decision C for the BUTTONS only - the server
 * (actions, service, RLS, database guard) decides again on every request.
 */
export function canRecordCompletions(role: MemberRole, isAssignedTrainer: boolean): boolean {
  if (role === "owner" || role === "admin" || role === "coordinator") return true;
  return role === "assessor" && isAssignedTrainer;
}
