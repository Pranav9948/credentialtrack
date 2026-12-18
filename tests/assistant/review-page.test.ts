import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { ASSISTANT_READ_FAILURES } from "@/server/db/schema";
import type { MemberRole } from "@/server/authz/permissions";

/**
 * Stage 14.4 without a database: the page as each role sees it, the texts for every state and
 * error, the query string, and that nothing behind the page can reach the AI model.
 * tests/db/assistant-review.test.ts covers the actions and the data.
 */
vi.mock("@/components/notification-bell", () => ({ NotificationBell: () => null }));

const { ReviewView } = await import("@/app/org/[slug]/assistant-materials/review-view");
const { FAILURES } = await import("@/app/org/[slug]/assistant-materials/format");
const { parseReviewQuery } = await import("@/server/assistant/review");
const { navItemsFor } = await import("@/components/org-nav");

type Page = import("@/server/assistant/review").ReviewPage;
type Item = Page["items"][number];

const item = (over: Partial<Item> = {}): Item => ({
  id: "00000000-0000-4000-8000-000000000001",
  title: "Hand hygiene",
  fileName: "hygiene.pdf",
  mimeType: "application/pdf",
  sizeBytes: 2048,
  programName: "Infection control",
  courseName: "Basics",
  moduleName: "Week 1",
  readable: true,
  notInUse: null,
  approval: null,
  ...over,
});
const approval = (over: Partial<NonNullable<Item["approval"]>> = {}): Item["approval"] => ({
  at: new Date("2026-12-18T10:00:00Z"),
  byName: "Casey Coordinator",
  status: "queued",
  failure: null,
  pieces: null,
  ...over,
});
function html(items: Item[], role: MemberRole = "owner", over: Partial<Page> = {}) {
  const data: Page = {
    enabled: false,
    items,
    counts: { all: items.length, open: 0, approved: 0, failed: 0 },
    filter: "all",
    page: 1,
    pages: 1,
    ...over,
  };
  return renderToString(createElement(ReviewView, { slug: "northwind", name: "N", role, data }));
}
/** The labels of the visible buttons (the ones that open a dialog). */
const buttons = (markup: string) =>
  [...markup.matchAll(/<button[^>]*aria-haspopup="dialog"[^>]*>([^<]*)</g)].map((m) => m[1]);

describe("the switch on the page", () => {
  it.each(["owner", "admin"] as const)("%s sees it, off by default", (role) => {
    const off = html([], role);
    expect(off).toContain("Off</span>");
    expect(buttons(off)).toEqual(["Turn on"]);
    expect(buttons(html([], role, { enabled: true }))).toEqual(["Turn off"]);
  });
  it("a coordinator sees the state, but no button", () => {
    const page = html([], "coordinator", { enabled: true });
    expect(page).toContain("On</span>");
    expect(page).toContain("Only owners and admins can change this.");
    expect(buttons(page)).toEqual([]);
  });
});

describe("a material on the page", () => {
  it("not approved: approve (with a required confirmation) or reject", () => {
    const page = html([item()]);
    expect(page).toContain("Not approved</span>");
    expect(page).toContain("The assistant does not use this material.");
    expect(page).toContain("Infection control · Basics · Week 1");
    expect(buttons(page)).toEqual(["Turn on", "Approve", "Reject"]);
    const boxes = page.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? [];
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toContain('name="confirmed"');
    expect(boxes[0]).toContain("required");
    expect(boxes[0]).not.toContain("checked");
    expect(page).toContain("It contains no patient records");
  });
  it.each([
    ["queued", "Waiting to be read", "when the file has been read"],
    ["reading", "Being read", "when the file has been read"],
    ["ready", "Read", "The assistant can use this material (3 text sections)."],
  ] as const)("%s: shows the state and who approved it", (status, label, usage) => {
    const pieces = status === "ready" ? 3 : null;
    const page = html([item({ approval: approval({ status, pieces }) })]);
    expect(page).toContain("Approved</span>");
    expect(page).toContain(`${label}</span>`);
    expect(page).toContain(usage);
    expect(page).toContain("Approved by Casey Coordinator on ");
    expect(page).toContain("2026-12-18");
    expect(buttons(page)).toEqual(["Turn on", "Withdraw approval"]);
  });
  it.each(ASSISTANT_READ_FAILURES)("failed with %s: says why in plain words", (failure) => {
    const page = html([item({ approval: approval({ status: "failed", failure }) })]);
    expect(page).toContain("Could not be read</span>");
    expect(page).toContain(`Reading failed: ${FAILURES[failure].text}`);
    expect(page).not.toContain(failure.includes("_") ? failure : `"${failure}"`);
    const retry = ["stale", "storage_unavailable", "database_unavailable", "internal"];
    expect(buttons(page)).toEqual([
      "Turn on",
      ...(retry.includes(failure) ? ["Try again"] : []),
      "Withdraw approval",
    ]);
  });
  it("a file type the assistant cannot read: the reason, and no buttons", () => {
    const page = html([item({ readable: false, mimeType: "video/mp4" })]);
    expect(page).toContain("The assistant can read PDF, Word and PowerPoint files only.");
    expect(buttons(page)).toEqual(["Turn on"]);
  });
  it("approved but archived: says it is not used", () => {
    const ready = approval({ status: "ready", pieces: 1 });
    const gone = html([item({ approval: ready, notInUse: "material_archived" })]);
    expect(gone).toContain("because it is archived");
    expect(gone).not.toContain("The assistant can use this material");
    const training = html([item({ approval: ready, notInUse: "training_archived" })]);
    expect(training).toContain("because its program, course or module is archived");
  });
  it("a person who left is not named; titles cannot inject HTML", () => {
    const page = html([
      item({ title: "<script>alert(1)</script>", approval: approval({ byName: null }) }),
    ]);
    expect(page).toContain("Approved by a former member");
    expect(page).not.toContain("<script>alert");
  });
});

describe("filters and pages", () => {
  it("marks the current filter and keeps it when turning pages", () => {
    const page = html([item()], "owner", {
      filter: "open",
      page: 2,
      pages: 3,
      counts: { all: 130, open: 120, approved: 8, failed: 2 },
    });
    const current = page.match(/<a[^>]*aria-current="page"[^>]*>(?:(?!<svg)[^<])*</g) ?? [];
    expect(current.map((a) => a.replace(/<a[^>]*>|<$/g, ""))).toContain("Not approved (120)");
    expect(page).toContain("Page 2 of 3");
    expect(page).toContain('href="/org/northwind/assistant-materials?show=open"');
    expect(page).toContain("show=open&amp;page=3");
  });
  it("reads the query string; anything unknown becomes the first page of everything", () => {
    expect(parseReviewQuery({ show: "failed", page: "3" })).toEqual({ filter: "failed", page: 3 });
    expect(parseReviewQuery({ show: ["open", "x"], page: ["2"] })).toEqual({
      filter: "open",
      page: 2,
    });
    for (const page of ["0", "-1", "1.5", "1e3", "x", "99999999999", "", undefined]) {
      expect(parseReviewQuery({ page, show: "constructor" })).toEqual({ filter: "all", page: 1 });
    }
  });
});

describe("navigation", () => {
  it.each([
    ["owner", true],
    ["admin", true],
    ["coordinator", true],
    ["assessor", false],
    ["learner", false],
  ] as const)("%s sees the link: %s", (role, visible) => {
    expect(navItemsFor(role).some((i) => i.key === "assistant-materials")).toBe(visible);
  });
});

describe("no AI model behind this page", () => {
  /** Every file of the project that the given files import, directly or through others. */
  function reachable(entries: string[]) {
    const files = new Set<string>();
    const packages = new Set<string>();
    const visit = (file: string) => {
      if (files.has(file)) return;
      files.add(file);
      for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8")).importedFiles) {
        const base = fileName.startsWith("@/")
          ? join("src", fileName.slice(2))
          : fileName.startsWith(".")
            ? join(dirname(file), fileName)
            : null;
        if (!base) {
          packages.add(fileName);
          continue;
        }
        const found = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find(
          (f) => /\.tsx?$/.test(f) && existsSync(f),
        );
        if (found) visit(found);
      }
    };
    entries.forEach(visit);
    return {
      files: [...files].map((f) => relative(".", f).replaceAll("\\", "/")),
      packages: [...packages],
    };
  }
  it("neither the page nor its actions reach the model, Bedrock or the file reader", () => {
    const dir = join("src", "app", "org", "[slug]", "assistant-materials");
    const { files, packages } = reachable(
      ["page.tsx", "actions.ts", "review-view.tsx"].map((f) => join(dir, f)),
    );
    expect(files).toContain("src/server/assistant/review.ts");
    expect(files.filter((f) => f.startsWith("src/server/assistant/"))).toEqual([
      "src/server/assistant/review.ts",
    ]);
    expect(packages.filter((p) => /bedrock/i.test(p))).toEqual([]);
    // The scan itself works: the model's configuration does reach Bedrock.
    const model = reachable([join("src", "server", "assistant", "config.ts")]);
    expect(model.packages.some((p) => /bedrock/i.test(p))).toBe(true);
  });
});
