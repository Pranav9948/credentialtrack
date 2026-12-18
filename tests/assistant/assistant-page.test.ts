import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantAnswer } from "@/server/assistant/answer";
import type { PublicAnswer, PublicRefusal } from "@/server/assistant/public-answer";

/**
 * Stage 14.6 without a database: what the browser gets (no ids, no source text), the texts of
 * every state, the reset time in the reader's own time zone, the navigation for every role, and
 * that the page keeps the question only in memory. tests/db/assistant-route.test.ts covers the
 * route on the real database.
 */
vi.mock("@/components/notification-bell", () => ({ NotificationBell: () => null }));

const { publicAnswer } = await import("@/server/assistant/public-answer");
const { AskForm, Result } = await import("@/app/org/[slug]/assistant/ask-form");
const F = await import("@/app/org/[slug]/assistant/format");
const { navItemsFor } = await import("@/components/org-nav");
const { AssistantView } = await import("@/app/org/[slug]/assistant/assistant-view");

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MATERIAL = "6f1d2c3b-1111-4222-8333-944455556666";
const SENT = { asked: "when must gloves be changed?", leftOut: ["please"] };
const RESETS = "2026-12-19T00:00:00.000Z";

const engineAnswer: AssistantAnswer = {
  kind: "answer",
  statements: [
    {
      text: "Change gloves between patients.",
      quote: "Change gloves between patients.",
      source: 0,
    },
    { text: "Wash for 20 seconds.", quote: "Wash your hands with soap for 20 seconds.", source: 1 },
  ],
  sources: [
    { materialId: MATERIAL, title: "Infection control guide", page: 3 },
    { materialId: MATERIAL, title: "Hand hygiene slides", page: 4, unit: "slide" },
  ],
  ...SENT,
};
const html = (answer: PublicAnswer) =>
  renderToString(createElement(Result, { answer, resetsAt: RESETS, onRetry: () => {} }));

describe("what the browser gets", () => {
  it("an answer: statements, titles and pages, the question sent; no ids and no quotes", () => {
    const pub = publicAnswer(engineAnswer);
    expect(pub).toEqual({
      kind: "answer",
      statements: [
        { text: "Change gloves between patients.", source: 0 },
        { text: "Wash for 20 seconds.", source: 1 },
      ],
      sources: [
        { title: "Infection control guide", page: 3, unit: "page" },
        { title: "Hand hygiene slides", page: 4, unit: "slide" },
      ],
      ...SENT,
    });
    const json = JSON.stringify(pub);
    expect(json).not.toMatch(UUID);
    expect(json).not.toContain("quote");
    expect(json).not.toContain("Wash your hands with soap");
  });

  it("every other result keeps only what is needed", () => {
    expect(publicAnswer({ kind: "not_found" })).toEqual({ kind: "not_found" });
    expect(publicAnswer({ kind: "not_found", ...SENT })).toEqual({ kind: "not_found", ...SENT });
    expect(publicAnswer({ kind: "refused", reason: "not_checkable", words: ["Nowak"] })).toEqual({
      kind: "refused",
      reason: "not_checkable",
      words: ["Nowak"],
    });
    expect(publicAnswer({ kind: "refused", reason: "personal_data", words: [] })).toEqual({
      kind: "refused",
      reason: "personal_data",
    });
    expect(publicAnswer({ kind: "limit", scope: "user" })).toEqual({
      kind: "limit",
      scope: "user",
    });
    expect(publicAnswer({ kind: "disabled" })).toEqual({ kind: "disabled" });
    expect(publicAnswer({ kind: "unavailable", ...SENT })).toEqual({
      kind: "unavailable",
      ...SENT,
    });
    // Extra fields of a future engine version never pass through.
    const extra = { kind: "not_found", materialId: MATERIAL, content: "secret text" } as never;
    expect(JSON.stringify(publicAnswer(extra))).toBe('{"kind":"not_found"}');
  });
});

describe("the page's texts and states", () => {
  it("an answer shows each statement with its numbered source, titles with pages, and the sent question", () => {
    const page = html(publicAnswer(engineAnswer));
    expect(page).toContain("Answer from your training material");
    expect(page).toContain("Change gloves between patients.");
    expect(page).toContain('href="#assistant-source-1"');
    expect(page).toContain('id="assistant-source-2"');
    expect(page).toContain("[1] Infection control guide, page 3");
    expect(page).toContain("[2] Hand hygiene slides, slide 4");
    expect(page).toContain("Question sent to the AI");
    expect(page).toContain("when must gloves be changed?");
    expect(page).toContain("Left out by the privacy check: please");
    expect(page).toContain('aria-label="Source 1: Infection control guide, page 3"');
    expect(page).not.toMatch(UUID);
  });

  it("not found says so clearly, with the sent question when the model was asked", () => {
    expect(html({ kind: "not_found" })).toContain(F.NOT_FOUND.title);
    expect(html({ kind: "not_found" })).not.toContain("Question sent to the AI");
    expect(html({ kind: "not_found", ...SENT })).toContain("Question sent to the AI");
  });

  it.each(Object.keys(F.REFUSALS) as PublicRefusal[])(
    "refusal %s has its own clear text",
    (reason) => {
      const page = html({ kind: "refused", reason });
      expect(page).toContain(F.REFUSALS[reason].title.replace(/'/g, "&#x27;"));
      expect(F.REFUSALS[reason].text.length).toBeGreaterThan(40);
    },
  );

  it("medical, patient, personal and certificate refusals name the reason", () => {
    expect(F.REFUSALS.medical_advice.title).toBe("The assistant cannot give medical advice");
    expect(F.REFUSALS.medical_advice.text).toMatch(/diagnose.*treatment/);
    expect(F.REFUSALS.patient_data.title).toMatch(/patients/);
    expect(F.REFUSALS.personal_data.title).toMatch(/personal information/);
    expect(F.REFUSALS.credential_claim.title).toMatch(/certificates/);
  });

  it("shows the words that could not be checked, to the person who typed them", () => {
    const page = html({ kind: "refused", reason: "not_checkable", words: ["Nowak"] });
    expect(page).toContain("Words that could not be checked: ");
    expect(page).toMatch(/>Nowak<\/span>/);
  });

  it("limits, off, unavailable", () => {
    expect(html({ kind: "limit", scope: "user" })).toContain(F.LIMITS.user);
    expect(html({ kind: "limit", scope: "organization" })).toContain(F.LIMITS.organization);
    expect(html({ kind: "disabled" })).toContain("The AI assistant is turned off");
    const down = html({ kind: "unavailable", ...SENT });
    expect(down).toContain('role="alert"');
    expect(down).toContain("Try again");
    expect(down).toContain("Question sent to the AI");
  });

  it("the form: label, hint, limit of characters, questions left; disabled at 0", () => {
    const form = (questionsLeft: number) =>
      renderToString(
        createElement(AskForm, {
          slug: "t",
          initial: { enabled: true, questionsLeft, resetsAt: RESETS },
        }),
      );
    const open = form(7);
    expect(open).toMatch(/<label for="[^"]+"[^>]*>Your question<\/label>/);
    expect(open).toContain(`maxLength="${F.MAX_QUESTION_CHARACTERS}"`);
    expect(open).toContain("7 questions left today");
    expect(open).toContain('aria-describedby="');
    expect(open).not.toMatch(/<textarea[^>]* disabled=""/);
    const closed = form(0);
    expect(closed).toContain("0 questions left today");
    expect(closed).toMatch(/<textarea[^>]* disabled=""/);
    expect(closed).toMatch(/<button type="submit" disabled=""/);
  });

  it("small helpers", () => {
    expect(F.questionsLeftText(1)).toBe("1 question left today");
    expect(F.sourceLabel({ title: "Guide", page: 12, unit: "page" })).toBe("Guide, page 12");
    expect(F.sourceLabel({ title: "Slides", page: 4, unit: "slide" })).toBe("Slides, slide 4");
    // Word files have no fixed pages.
    expect(F.sourceLabel({ title: "Policy", page: null, unit: "page" })).toBe("Policy");
    expect(F.resetText(RESETS, "en-AU", "Australia/Sydney")).toBe("11:00 am on 19 Dec");
    expect(F.resetText(RESETS, "en-GB", "UTC")).toMatch(/^0?0:00 on 19 Dec$/);
    expect(F.PRIVACY_NOTE).toMatch(/change the wording, and sometimes the meaning/);
    expect(F.NOT_SAVED).toMatch(/not saved/);
  });
});

describe("the page for each role, on and off", () => {
  const ROLES = ["owner", "admin", "coordinator", "assessor", "learner"] as const;
  const view = (role: (typeof ROLES)[number], enabled: boolean) =>
    renderToString(
      createElement(AssistantView, {
        slug: "t146",
        name: "Test org",
        role,
        status: { enabled, questionsLeft: enabled ? 20 : 0, resetsAt: RESETS },
      }),
    );

  it.each(ROLES)("%s: on, the form with the privacy note", (role) => {
    const page = view(role, true);
    expect(page).toContain("Ask the assistant");
    expect(page).toContain("Your question");
    expect(page).toContain(F.PRIVACY_NOTE);
    expect(page).toContain(F.NOT_SAVED);
    expect(page).toContain("20 questions left today");
    expect(page).not.toContain(F.DISABLED);
  });

  it.each(ROLES)("%s: off (the default), no form", (role) => {
    const page = view(role, false);
    expect(page).toContain(F.DISABLED);
    expect(page).not.toContain("Your question");
    expect(page).not.toContain("<textarea");
    const staff = role !== "assessor" && role !== "learner";
    expect(page.includes("/org/t146/assistant-materials"), role).toBe(staff);
  });
});

describe("navigation and privacy of the page code", () => {
  it.each(["owner", "admin", "coordinator", "assessor", "learner"] as const)(
    "%s sees Ask the assistant",
    (role) => {
      expect(navItemsFor(role).map((i) => i.key)).toContain("assistant");
    },
  );

  it("the question stays in memory: no storage, no URL, no Server Action, a POST route", () => {
    const form = readFileSync("src/app/org/[slug]/assistant/ask-form.tsx", "utf8");
    for (const banned of [
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "searchParams",
      "history.",
    ]) {
      expect(form, banned).not.toContain(banned);
    }
    expect(form).toContain('method: "POST"');
    expect(form).toContain('cache: "no-store"');
    expect(form).not.toContain('"use server"');
    const route = readFileSync("src/app/api/v1/orgs/[slug]/assistant/questions/route.ts", "utf8");
    expect(route).toContain('permission: "org:view", required: true');
    expect(route).toContain("publicAnswer(");
  });
});
