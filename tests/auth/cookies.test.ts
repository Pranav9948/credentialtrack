import { describe, expect, it } from "vitest";
import {
  FLOW_COOKIE,
  SESSION_COOKIE,
  cookieOptions,
  deleteChunkedCookie,
  isSecure,
  readChunkedCookie,
  writeChunkedCookie,
} from "@/server/auth/cookies";
import { makeJar } from "../helpers";

describe("cookie settings", () => {
  it("are HttpOnly, SameSite=Lax, Path=/", () => {
    expect(cookieOptions(60)).toEqual({
      httpOnly: true,
      secure: false, // tests use http://localhost:3000
      sameSite: "lax",
      path: "/",
      maxAge: 60,
    });
  });

  it("use plain names on http://localhost (the __Host- prefix needs HTTPS)", () => {
    expect(isSecure).toBe(false);
    expect(SESSION_COOKIE).toBe("ct_session");
    expect(FLOW_COOKIE).toBe("ct_auth_flow");
  });
});

describe("chunked cookies", () => {
  it("writes a small value as one cookie", () => {
    const jar = makeJar();
    writeChunkedCookie(jar, jar, "c", "small", 60);
    expect(jar.getAll()).toEqual([{ name: "c", value: "small" }]);
    expect(readChunkedCookie(jar, "c")).toBe("small");
  });

  it("splits a large value into chunks under 4 KB and reads it back", () => {
    const jar = makeJar();
    const big = "x".repeat(9000);
    writeChunkedCookie(jar, jar, "c", big, 60);
    const names = jar.getAll().map((c) => c.name);
    expect(names).toEqual(["c.0", "c.1", "c.2"]);
    for (const c of jar.getAll()) expect(c.value.length).toBeLessThan(4000);
    expect(readChunkedCookie(jar, "c")).toBe(big);
  });

  it("removes stale chunks when the value shrinks", () => {
    const jar = makeJar();
    writeChunkedCookie(jar, jar, "c", "x".repeat(9000), 60);
    writeChunkedCookie(jar, jar, "c", "small", 60);
    expect(jar.getAll()).toEqual([{ name: "c", value: "small" }]);
  });

  it("removes the single cookie when switching to chunks", () => {
    const jar = makeJar({ c: "old" });
    writeChunkedCookie(jar, jar, "c", "y".repeat(5000), 60);
    expect(jar.get("c")).toBeUndefined();
    expect(readChunkedCookie(jar, "c")).toBe("y".repeat(5000));
  });

  it("refuses absurdly large values", () => {
    const jar = makeJar();
    expect(() => writeChunkedCookie(jar, jar, "c", "z".repeat(20000), 60)).toThrow(/too large/);
  });

  it("deletes all parts", () => {
    const jar = makeJar({ c: "a", "c.0": "b", "c.1": "c", other: "keep" });
    deleteChunkedCookie(jar, jar, "c");
    expect(jar.getAll()).toEqual([{ name: "other", value: "keep" }]);
  });

  it("returns undefined when absent", () => {
    expect(readChunkedCookie(makeJar(), "c")).toBeUndefined();
  });
});
