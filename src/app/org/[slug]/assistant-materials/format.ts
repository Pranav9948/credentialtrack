import type { ReviewFilter, ReviewItem } from "@/server/assistant/review";
import type { AssistantReadFailure } from "@/server/db/schema";

/** Texts of the assistant review page (Stage 14.4). Display only. */

export const FILTER_LABELS: Record<ReviewFilter, string> = {
  all: "All",
  open: "Not approved",
  approved: "Approved",
  failed: "Could not be read",
};

/** What went wrong, and what the person can do. `retry`: reading the same file again may help. */
export const FAILURES: Record<AssistantReadFailure, { text: string; retry: boolean }> = {
  no_text: {
    text: "No text was found in this file. It may be a scan or contain only pictures. Replace it with a version that has real text.",
    retry: false,
  },
  encrypted: {
    text: "The file is protected with a password. Replace it with an unprotected version.",
    retry: false,
  },
  broken_file: {
    text: "The file is damaged or has an unexpected structure. Save it again and replace it.",
    retry: false,
  },
  too_large: {
    text: "The file has too much text or too many pages for the assistant. Split it into smaller files.",
    retry: false,
  },
  stale: { text: "Reading the file was interrupted several times.", retry: true },
  storage_unavailable: { text: "The file could not be opened from the storage.", retry: true },
  database_unavailable: { text: "The text of the file could not be saved.", retry: true },
  internal: { text: "An unexpected error happened while reading the file.", retry: true },
};

export interface StateBadge {
  tone: "success" | "warning" | "neutral" | "info" | "danger";
  label: string;
}

/** Is it approved? */
export function approvalBadge(item: ReviewItem): StateBadge {
  return item.approval
    ? { tone: "success", label: "Approved" }
    : { tone: "neutral", label: "Not approved" };
}

/** How far is the reading of the file? Only for approved materials. */
export function processingBadge(item: ReviewItem): StateBadge | null {
  if (!item.approval) return null;
  switch (item.approval.status) {
    case "queued":
      return { tone: "info", label: "Waiting to be read" };
    case "reading":
      return { tone: "warning", label: "Being read" };
    case "ready":
      return { tone: "success", label: "Read" };
    case "failed":
      return { tone: "danger", label: "Could not be read" };
  }
}

/** One sentence: does the assistant use this material, and if not, why? */
export function usageText(item: ReviewItem): string {
  if (!item.approval) {
    return item.readable
      ? "The assistant does not use this material."
      : "The assistant can read PDF, Word and PowerPoint files only.";
  }
  if (item.notInUse === "material_archived") {
    return "The assistant does not use this material, because it is archived.";
  }
  if (item.notInUse === "training_archived") {
    return "The assistant does not use this material, because its program, course or module is archived.";
  }
  switch (item.approval.status) {
    case "queued":
    case "reading":
      return "The assistant can use this material when the file has been read.";
    case "ready": {
      const n = item.approval.pieces ?? 0;
      return `The assistant can use this material (${n} text ${n === 1 ? "section" : "sections"}).`;
    }
    case "failed":
      return "The assistant does not use this material.";
  }
}

export function reviewHref(slug: string, filter: ReviewFilter, page = 1): string {
  const query = new URLSearchParams();
  if (filter !== "all") query.set("show", filter);
  if (page > 1) query.set("page", String(page));
  const text = query.toString();
  return `/org/${slug}/assistant-materials${text ? `?${text}` : ""}`;
}
