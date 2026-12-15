import { describe, expect, it } from "vitest";
import { EVENT_OPTIONS, SCOPE_OPTIONS } from "@/app/org/[slug]/settings/integrations/catalogue";
import { INTEGRATION_EVENT_TYPES, INTEGRATION_SCOPES } from "@/server/db/schema";

/** The form choices (client-side copy) match the database catalogue exactly. */
describe("integration form catalogue", () => {
  it("scopes match INTEGRATION_SCOPES", () => {
    expect(SCOPE_OPTIONS.map((o) => o.value)).toEqual([...INTEGRATION_SCOPES]);
  });
  it("event types match INTEGRATION_EVENT_TYPES", () => {
    expect(EVENT_OPTIONS.map((o) => o.value)).toEqual([...INTEGRATION_EVENT_TYPES]);
  });
});
