import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Stage 8.7 guards on the source code:
 * - every progress-changing API route requests a refresh after its service succeeds;
 * - the trusted anonymous read (app.cohort_progress_inputs) is used ONLY by the publisher.
 */
const API = "src/app/api/v1/orgs/[slug]";
const PROGRESS_ROUTES = [
  "hours/[entryId]/approve",
  "hours/[entryId]/reject",
  "my/enrollments/[enrollmentId]/hours",
  "my/hours/[entryId]",
  "my/hours/[entryId]/withdraw",
  "enrollments/[enrollmentId]/complete",
  "enrollments/[enrollmentId]/withdraw",
  "cohorts/[cohortId]/enrollments",
  "cohorts/[cohortId]",
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("progress refresh wiring", () => {
  it.each(PROGRESS_ROUTES)("%s requests a refresh after a successful change", (route) => {
    const source = readFileSync(join(API, route, "route.ts"), "utf8");
    expect(source).toContain('from "@/server/realtime/publisher"');
    expect(source).toMatch(/withProgressRefresh\(\s*\{ user, org \},\s*(withStatus\(201, )?await /);
  });

  it("the staff progress page and the member actions request a catch-up refresh", () => {
    expect(
      readFileSync("src/app/org/[slug]/cohorts/[cohortId]/progress/page.tsx", "utf8"),
    ).toContain("requestProgressRefresh(");
    expect(readFileSync("src/app/org/[slug]/members/actions.ts", "utf8")).toContain(
      "requestProgressRefresh(access)",
    );
  });
});

describe("trusted anonymous read is used only by the publisher", () => {
  it("no other source file mentions app.cohort_progress_inputs", () => {
    // A CALL (name followed by "("); describing its shape in a comment is fine.
    const users = sourceFiles("src").filter((f) =>
      readFileSync(f, "utf8").includes("cohort_progress_inputs("),
    );
    expect(users.map((f) => f.replace(/\\/g, "/"))).toEqual(["src/server/realtime/publisher.ts"]);
  });
});
