import { describe, expect, it } from "vitest";
import { DEFAULT_RETURN_TO, safeReturnTo } from "@/server/auth/return-to";

describe("safeReturnTo (open-redirect protection)", () => {
  it.each(["/dashboard", "/profile", "/profile?tab=security", "/dashboard#hours", "/a/b/c"])(
    "allows same-site path %s",
    (path) => {
      expect(safeReturnTo(path)).toBe(path);
    },
  );

  it.each([
    ["absolute URL", "https://evil.com"],
    ["protocol-relative URL", "//evil.com"],
    ["backslash trick", "/\\evil.com"],
    ["encoded-looking backslash", "/\\/evil.com"],
    ["javascript: URL", "javascript:alert(1)"],
    ["data: URL", "data:text/html,hi"],
    ["relative path", "dashboard"],
    ["control character", "/dash\nboard"],
    ["tab character", "/\t/evil.com"],
    ["empty string", ""],
    ["auth route (loop)", "/auth/login"],
    ["auth callback", "/auth/callback?code=x"],
    ["very long value", "/" + "a".repeat(600)],
  ])("rejects %s", (_label, value) => {
    expect(safeReturnTo(value)).toBe(DEFAULT_RETURN_TO);
  });

  it("rejects non-strings", () => {
    expect(safeReturnTo(null)).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo(undefined)).toBe(DEFAULT_RETURN_TO);
    expect(safeReturnTo(123)).toBe(DEFAULT_RETURN_TO);
  });

  it("normalises dot segments but stays on site", () => {
    expect(safeReturnTo("/profile/../dashboard")).toBe("/dashboard");
  });

  it("uses a custom fallback", () => {
    expect(safeReturnTo("https://evil.com", "/")).toBe("/");
  });
});
