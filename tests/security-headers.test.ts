import { describe, expect, it } from "vitest";
import nextConfig, { securityHeaders } from "../next.config";

const header = (key: string) => securityHeaders.find((h) => h.key === key)?.value;

describe("security headers", () => {
  it("apply to every route", async () => {
    const rules = await nextConfig.headers!();
    expect(rules).toEqual([{ source: "/:path*", headers: securityHeaders }]);
  });

  it("block framing by other sites (clickjacking)", () => {
    expect(header("X-Frame-Options")).toBe("DENY");
    expect(header("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });

  it("only allow forms to post to us and redirect to Cognito", () => {
    expect(header("Content-Security-Policy")).toContain(
      "form-action 'self' https://*.amazoncognito.com",
    );
  });

  it("prevent MIME sniffing and full-URL referrer leaks", () => {
    expect(header("X-Content-Type-Options")).toBe("nosniff");
    expect(header("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  });

  it("do not send HSTS on http://localhost", () => {
    expect(header("Strict-Transport-Security")).toBeUndefined();
  });
});
