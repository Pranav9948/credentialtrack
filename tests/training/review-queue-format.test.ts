import { describe, expect, it } from "vitest";
import {
  REVIEW_SORT_OPTIONS,
  REVIEW_STATUS_OPTIONS,
  reviewQueueHref,
} from "@/app/org/[slug]/_training/review-queue-format";
import { REVIEW_QUEUE_SORTS, REVIEW_QUEUE_STATUSES } from "@/server/training/hours";

/** Stage 10.8: review queue options and links keep every filter (and only real values). */
describe("review queue format", () => {
  const base = "/org/acme/cohorts/c1/hours";
  const defaults = { status: "submitted", sort: "submitted", dir: "asc", page: 1 } as const;

  it("the pickers offer exactly the values the server accepts", () => {
    expect(REVIEW_STATUS_OPTIONS.map((o) => o.value).sort()).toEqual(
      [...REVIEW_QUEUE_STATUSES].sort(),
    );
    expect(REVIEW_SORT_OPTIONS.map((o) => o.value).sort()).toEqual([...REVIEW_QUEUE_SORTS].sort());
  });

  it("defaults give the plain URL", () => {
    expect(reviewQueueHref(base, defaults)).toBe(base);
  });

  it("filters, sort and page are kept when paging", () => {
    const q = {
      status: "all",
      category: "online",
      assigned: "me",
      sort: "reviewer",
      dir: "desc",
      page: 2,
    } as const;
    expect(reviewQueueHref(base, q, 3)).toBe(
      `${base}?status=all&category=online&assigned=me&sort=reviewer&dir=desc&page=3`,
    );
    expect(reviewQueueHref(base, q, 1)).toBe(
      `${base}?status=all&category=online&assigned=me&sort=reviewer&dir=desc`,
    );
  });
});
