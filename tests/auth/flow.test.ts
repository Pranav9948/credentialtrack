import { describe, expect, it } from "vitest";
import { FLOW_COOKIE, SESSION_COOKIE } from "@/server/auth/cookies";
import { FLOW_MAX_AGE_SECONDS, clearFlow, readFlow, writeFlow } from "@/server/auth/flow";
import { sealSession } from "@/server/auth/session";
import { makeJar, makeSession } from "../helpers";

const flow = { state: "s1", nonce: "n1", codeVerifier: "v1", returnTo: "/profile" };

describe("sign-in flow cookie", () => {
  it("round-trips the safety codes and lasts 10 minutes", async () => {
    const jar = makeJar();
    await writeFlow(jar, flow);
    expect(jar.writes[0]).toMatchObject({
      name: FLOW_COOKIE,
      options: { maxAge: FLOW_MAX_AGE_SECONDS },
    });
    expect(FLOW_MAX_AGE_SECONDS).toBe(600);
    expect(await readFlow(jar)).toMatchObject(flow);
  });

  it("does not expose the PKCE verifier", async () => {
    const jar = makeJar();
    await writeFlow(jar, { ...flow, codeVerifier: "super-secret-verifier" });
    expect(jar.get(FLOW_COOKIE)?.value).not.toContain("super-secret-verifier");
  });

  it("rejects a session cookie pasted into the flow cookie", async () => {
    const sessionValue = await sealSession(makeSession());
    expect(await readFlow(makeJar({ [FLOW_COOKIE]: sessionValue }))).toBeNull();
    expect(SESSION_COOKIE).not.toBe(FLOW_COOKIE);
  });

  it("returns null when missing or tampered", async () => {
    expect(await readFlow(makeJar())).toBeNull();
    expect(await readFlow(makeJar({ [FLOW_COOKIE]: "garbage" }))).toBeNull();
  });

  it("clears the cookie", () => {
    const jar = makeJar({ [FLOW_COOKIE]: "x" });
    clearFlow(jar);
    expect(jar.get(FLOW_COOKIE)).toBeUndefined();
  });
});
