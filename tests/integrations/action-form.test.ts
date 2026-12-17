import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegrationActionState } from "@/app/org/[slug]/settings/integrations/actions";

/**
 * Stage 13.9: a rotation makes its own button obsolete. The new secret exists only in this form's
 * result and is shown once, so it must stay on the page when the button goes.
 */
let state: IntegrationActionState;
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [state, () => undefined, false],
}));

const { ActionForm } = await import("@/app/org/[slug]/settings/integrations/action-form");

const render = (available?: boolean) =>
  renderToStaticMarkup(
    createElement(ActionForm, {
      action: async () => state,
      label: "Rotate secret",
      pendingLabel: "…",
      available,
    }),
  );

describe("integration action form", () => {
  beforeEach(() => {
    state = { status: "idle" };
  });

  it("shows the button, or nothing at all while it is not available", () => {
    expect(render()).toContain("Rotate secret");
    expect(render(false)).toBe("");
  });

  it("keeps the message and the one-time secret when the action is no longer available", () => {
    state = {
      status: "success",
      message: "A second client secret was added.",
      oneTime: {
        title: "New client secret",
        values: [{ label: "New client secret", value: "shown-once", secret: true }],
        note: "Copy it now.",
      },
    };
    const html = render(false);
    expect(html).toContain("shown-once");
    expect(html).toContain("A second client secret was added.");
    expect(html).not.toContain("<form");
  });
});
