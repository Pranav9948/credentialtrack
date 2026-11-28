import { describe, expect, it } from "vitest";
import { nameFrom, verifiedEmailFrom } from "@/server/users/sync";

describe("verifiedEmailFrom (only verified emails are used)", () => {
  it("returns the email when email_verified is exactly true", () => {
    expect(
      verifiedEmailFrom({ sub: "s", email: " test.learner@example.com ", email_verified: true }),
    ).toBe("test.learner@example.com");
  });

  it.each([
    ["false", false],
    ["the string 'true'", "true"],
    ["missing", undefined],
    ["1", 1],
  ])("returns null when email_verified is %s", (_label, value) => {
    expect(
      verifiedEmailFrom({ sub: "s", email: "a@example.com", email_verified: value }),
    ).toBeNull();
  });

  it.each([["not-an-email"], [""], ["a@b@c"], [42], ["x".repeat(320) + "@example.com"]])(
    "returns null for an invalid email (%s)",
    (email) => {
      expect(verifiedEmailFrom({ sub: "s", email, email_verified: true })).toBeNull();
    },
  );
});

describe("nameFrom", () => {
  it("trims, strips control characters and limits to 100 characters", () => {
    expect(nameFrom({ sub: "s", name: "  Test\u0000 Learner\n " })).toBe("Test Learner");
    expect(nameFrom({ sub: "s", name: "a".repeat(150) })).toHaveLength(100);
  });

  it("returns an empty string when missing", () => {
    expect(nameFrom({ sub: "s" })).toBe("");
    expect(nameFrom({ sub: "s", name: 7 })).toBe("");
  });
});
