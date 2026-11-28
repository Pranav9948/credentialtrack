import { describe, expect, it } from "vitest";
import { RESERVED_SLUGS, organizationInputSchema } from "@/server/orgs/organizations";
import { normalizeSlug } from "@/server/orgs/slug";

const parse = (name: unknown, slug: unknown) => organizationInputSchema.safeParse({ name, slug });
const slugError = (slug: string) =>
  parse("Valid Name", slug).error?.issues.find((i) => i.path[0] === "slug")?.message;

describe("organization name validation (server)", () => {
  it("trims and accepts a normal name", () => {
    expect(parse("  Northwind Training  ", "northwind").data?.name).toBe("Northwind Training");
  });

  it.each([
    ["missing", undefined, "Please enter a name."],
    ["blank", "   ", "Please enter a name."],
    ["too long", "a".repeat(101), "Name must be 100 characters or fewer."],
    ["control characters", "North\u0000wind", "Name contains invalid characters."],
  ])("rejects a %s name", (_label, name, message) => {
    expect(parse(name, "northwind").error?.issues[0]?.message).toBe(message);
  });
});

describe("organization slug validation (same rule as the database)", () => {
  it.each(["abc", "northwind", "acme-skills", "a1b", "x".repeat(40), "123-training"])(
    "accepts %s",
    (slug) => {
      expect(parse("Org", slug).success).toBe(true);
    },
  );

  it("lowercases and trims before validating (so 'NorthWind' is the same as 'northwind')", () => {
    expect(parse("Org", "  NorthWind-Academy ").data?.slug).toBe("northwind-academy");
  });

  it.each([
    ["too short", "ab"],
    ["too long", "x".repeat(41)],
    ["spaces", "bad slug"],
    ["leading hyphen", "-edge"],
    ["trailing hyphen", "edge-"],
    ["double hyphen", "a--b"],
    ["underscore", "a_b_c"],
    ["dot / path", "../etc"],
    ["non-ASCII", "écoles"],
  ])("rejects %s", (_label, slug) => {
    expect(slugError(slug)).toMatch(/3-40 lowercase letters/);
  });

  it.each([...RESERVED_SLUGS])("rejects reserved slug %s", (slug) => {
    expect(slugError(slug)).toMatch(/reserved/);
  });

  it("agrees with normalizeSlug used for URLs", () => {
    for (const slug of ["northwind", "NorthWind", "a--b", "ab", "acme-skills"]) {
      const viaSchema = parse("Org", slug).success;
      const viaUrl = normalizeSlug(slug) !== null && !RESERVED_SLUGS.has(slug.toLowerCase());
      expect(viaSchema).toBe(viaUrl);
    }
  });
});
