import { describe, expect, it } from "vitest";
import { deriveKey, nowSeconds, seal, unseal } from "@/server/auth/crypto";

const SECRET = "test-session-secret-0123456789-abcdefghijklmnopqrstuvwxyz";

describe("cookie encryption", () => {
  const key = deriveKey(SECRET, "session");

  it("round-trips a payload", async () => {
    const sealed = await seal({ hello: "world" }, key, nowSeconds() + 60);
    expect(await unseal<{ hello: string }>(sealed, key)).toMatchObject({ hello: "world" });
  });

  it("hides the contents (not readable without the key)", async () => {
    const sealed = await seal({ email: "test.learner@example.com" }, key, nowSeconds() + 60);
    expect(sealed).not.toContain("test.learner");
    expect(Buffer.from(sealed.split(".")[3] ?? "", "base64url").toString()).not.toContain(
      "test.learner",
    );
  });

  it("rejects a tampered value", async () => {
    const sealed = await seal({ role: "learner" }, key, nowSeconds() + 60);
    const parts = sealed.split(".");
    const ct = parts[3];
    parts[3] = (ct[0] === "A" ? "B" : "A") + ct.slice(1);
    expect(await unseal(parts.join("."), key)).toBeNull();
  });

  it("rejects garbage", async () => {
    expect(await unseal("not-a-token", key)).toBeNull();
    expect(await unseal("", key)).toBeNull();
  });

  it("rejects a value encrypted with a different secret", async () => {
    const other = deriveKey("another-secret-0123456789-abcdefghijklmnop", "session");
    const sealed = await seal({ a: 1 }, other, nowSeconds() + 60);
    expect(await unseal(sealed, key)).toBeNull();
  });

  it("uses different keys per purpose (flow cookie cannot be used as a session)", async () => {
    const flowKey = deriveKey(SECRET, "auth-flow");
    expect(Buffer.from(flowKey).equals(Buffer.from(key))).toBe(false);
    const sealed = await seal({ a: 1 }, flowKey, nowSeconds() + 60);
    expect(await unseal(sealed, key)).toBeNull();
  });

  it("rejects an expired value", async () => {
    const sealed = await seal({ a: 1 }, key, nowSeconds() - 10);
    expect(await unseal(sealed, key)).toBeNull();
  });

  it("derives a 256-bit key", () => {
    expect(key).toHaveLength(32);
  });
});
