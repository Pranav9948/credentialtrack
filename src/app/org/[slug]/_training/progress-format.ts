import type { MemberRole } from "@/server/db/schema";
import type { CompletionRecord, RequirementInfo } from "@/server/training/progress";
import type { ProgressResult } from "@/server/training/progress-calc";
import { formatMinutes } from "./ui";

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

/** A requirement in words. */
export function requirementLabel(
  r: Pick<RequirementInfo, "kind" | "minMinutes" | "course" | "module">,
): string {
  switch (r.kind) {
    case "min_hours":
      return `At least ${formatMinutes(r.minMinutes ?? 0)} of approved training`;
    case "course":
      return `Complete course: ${r.course?.name || "(course)"}`;
    case "module":
      return `Complete module: ${r.module?.name || "(module)"}${r.course?.name ? ` (${r.course.name})` : ""}`;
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
