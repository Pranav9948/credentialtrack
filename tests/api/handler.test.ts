import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { apiRoute, withStatus } from "@/server/api/handler";
import { MAX_BODY_BYTES } from "@/server/api/validation";
import { SESSION_COOKIE } from "@/server/auth/cookies";
import { refreshSession } from "@/server/auth/refresh";
import { readSession } from "@/server/auth/session";
import { evaluateOrgAccess } from "@/server/authz/org-access";
import { ConflictError, type ErrorResponseBody } from "@/server/errors";
import { captureLogs } from "@/server/log/logger";
import {
  TEST_USER,
  makeJar,
  makeRequest,
  makeSession,
  now,
  sessionCookie,
  setCookies,
} from "../helpers";

vi.mock("@/server/auth/refresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/refresh")>()),
  refreshSession: vi.fn(),
}));
vi.mock("@/server/authz/org-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/authz/org-access")>()),
  evaluateOrgAccess: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(refreshSession).mockReset();
  vi.mocked(evaluateOrgAccess).mockReset();
});

const DB_USER_ID = "7c4be3d0-1a6d-4711-a727-3ea786e26c28";
const ORG = { id: "a1f0c3d2-0000-4000-8000-000000000001", slug: "northwind", name: "Northwind" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ctx = { params: Promise.resolve({}) };

/** A signed-in session with a database user id (as after the Stage 5 user sync). */
const userSession = (overrides: Parameters<typeof makeSession>[0] = {}) =>
  makeSession({ user: { ...TEST_USER, dbUserId: DB_USER_ID }, ...overrides });

const signedIn = async (overrides?: Parameters<typeof makeSession>[0]) =>
  sessionCookie(userSession(overrides));

/** Parsed API response (error is only present on error responses). */
type ApiJson = { data?: unknown; error: ErrorResponseBody["error"] };
const json = async (res: Response) => (await res.json()) as ApiJson;

/** A route that echoes what the wrapper gave the handler. */
const echo = apiRoute({ route: "/api/v1/test" }, async (c) => ({ user: c.user, org: c.org }));

describe("apiRoute: request IDs", () => {
  it("creates one and returns it on success", async () => {
    const res = await echo(makeRequest("/api/v1/test", { cookies: await signedIn() }), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toMatch(UUID);
  });

  it("reuses a safe incoming ID, replaces an unsafe one, and puts it in error bodies", async () => {
    const ok = await echo(
      makeRequest("/api/v1/test", { headers: { "x-request-id": "lb-trace-1234" } }),
      ctx,
    );
    expect(ok.headers.get("x-request-id")).toBe("lb-trace-1234");
    expect((await json(ok)).error.requestId).toBe("lb-trace-1234"); // 401 (no session)

    const bad = await echo(
      makeRequest("/api/v1/test", { headers: { "x-request-id": "bad id <x>" } }),
      ctx,
    );
    expect(bad.headers.get("x-request-id")).toMatch(UUID);
    expect((await json(bad)).error.requestId).toBe(bad.headers.get("x-request-id"));
  });
});

describe("apiRoute: authentication (JSON 401, never a redirect)", () => {
  it("no cookie -> 401, no redirect, no cookie changes", async () => {
    const res = await echo(makeRequest("/api/v1/test"), ctx);
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(await json(res)).toEqual({
      error: { code: "UNAUTHENTICATED", message: "Please sign in.", requestId: expect.any(String) },
    });
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it.each([
    ["tampered", async () => ({ [SESSION_COOKIE]: "forged.value" })],
    ["expired", async () => signedIn({ expiresAt: now() - 1 })],
  ])("%s cookie -> 401 and the cookie is deleted", async (_label, cookies) => {
    const res = await echo(makeRequest("/api/v1/test", { cookies: await cookies() }), ctx);
    expect(res.status).toBe(401);
    expect(setCookies(res)[SESSION_COOKIE].raw).toMatch(/Max-Age=0/);
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it("session without a database user id -> 401 'sign in again'", async () => {
    const res = await echo(makeRequest("/api/v1/test", { cookies: await sessionCookie() }), ctx);
    expect(res.status).toBe(401);
    expect((await json(res)).error.message).toBe("Please sign in again.");
  });

  it("gives the handler only the database user id - never the session or tokens", async () => {
    const res = await echo(makeRequest("/api/v1/test", { cookies: await signedIn() }), ctx);
    expect(await json(res)).toEqual({ data: { user: { id: DB_USER_ID }, org: null } });
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it("auth: 'none' needs no session and gives user = null", async () => {
    const open = apiRoute({ route: "/api/v1/open", auth: "none" }, async ({ user }) => ({ user }));
    const res = await open(makeRequest("/api/v1/open"), ctx);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ data: { user: null } });
  });
});

describe("apiRoute: silent session renewal", () => {
  const expiring = () => userSession({ accessTokenExpiresAt: now() + 10 });
  const renewedFrom = (old: ReturnType<typeof userSession>) => ({
    ...old,
    accessToken: "renewed-token",
    accessTokenExpiresAt: now() + 3600,
  });
  const cookieSession = (res: Response) =>
    readSession(makeJar({ [SESSION_COOKIE]: setCookies(res)[SESSION_COOKIE].value }));

  it("renews an expiring token and sets the new cookie on the success response", async () => {
    const old = expiring();
    vi.mocked(refreshSession).mockResolvedValue(renewedFrom(old));
    const res = await echo(makeRequest("/api/v1/test", { cookies: await sessionCookie(old) }), ctx);
    expect(refreshSession).toHaveBeenCalledOnce();
    expect(res.status).toBe(200);
    expect(setCookies(res)[SESSION_COOKIE].raw).toMatch(/HttpOnly/i);
    expect((await cookieSession(res))?.accessToken).toBe("renewed-token");
  });

  it("also sets the renewed cookie when the handler fails (error responses too)", async () => {
    const old = expiring();
    vi.mocked(refreshSession).mockResolvedValue(renewedFrom(old));
    const failing = apiRoute({ route: "/api/v1/fail" }, async () => {
      throw new ConflictError("That already exists.");
    });
    const res = await failing(
      makeRequest("/api/v1/fail", { cookies: await sessionCookie(old) }),
      ctx,
    );
    expect(res.status).toBe(409);
    expect((await cookieSession(res))?.accessToken).toBe("renewed-token");
  });

  it("also sets the renewed cookie on validation errors", async () => {
    const old = expiring();
    vi.mocked(refreshSession).mockResolvedValue(renewedFrom(old));
    const strict = apiRoute(
      { route: "/api/v1/q", query: z.object({}).strict() },
      async () => "never",
    );
    const res = await strict(
      makeRequest("/api/v1/q?x=1", { cookies: await sessionCookie(old) }),
      ctx,
    );
    expect(res.status).toBe(400);
    expect((await cookieSession(res))?.accessToken).toBe("renewed-token");
  });

  it("renewal refused -> JSON 401, cookie deleted, no redirect", async () => {
    vi.mocked(refreshSession).mockResolvedValue(null);
    const res = await echo(
      makeRequest("/api/v1/test", { cookies: await signedIn({ accessTokenExpiresAt: now() - 1 }) }),
      ctx,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect((await json(res)).error.code).toBe("UNAUTHENTICATED");
    expect(setCookies(res)[SESSION_COOKIE].raw).toMatch(/Max-Age=0/);
  });
});

describe("apiRoute: Zod validation", () => {
  const route = apiRoute(
    {
      route: "/api/v1/things",
      query: z.object({ limit: z.coerce.number().int().min(1).max(50).optional() }).strict(),
      body: z.object({ name: z.string().min(1, { message: "Please enter a name." }) }).strict(),
    },
    async ({ query, body }) => withStatus(201, { query, body }),
  );
  const post = (body: BodyInit | null, headers: Record<string, string> = {}, search = "") =>
    signedIn().then(
      (cookies) =>
        new NextRequest(`http://localhost:3000/api/v1/things${search}`, {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            cookie: `${SESSION_COOKIE}=${cookies.ct_session}`,
            ...headers,
          },
        }),
    );

  it("passes validated, typed input to the handler (and uses the handler's status)", async () => {
    const res = await route(await post(JSON.stringify({ name: "Hours" }), {}, "?limit=5"), ctx);
    expect(res.status).toBe(201);
    expect(await json(res)).toEqual({ data: { query: { limit: 5 }, body: { name: "Hours" } } });
  });

  it("invalid fields -> 400 with fieldErrors, never echoing the sent values", async () => {
    const res = await route(
      await post(JSON.stringify({ name: "" }), {}, "?limit=secret-value-999"),
      ctx,
    );
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body.error.code).toBe("VALIDATION_FAILED");
    expect(body.error.fieldErrors).toMatchObject({ limit: expect.any(String) });
    expect(JSON.stringify(body)).not.toContain("secret-value-999");
    const bodyRes = await route(await post(JSON.stringify({ name: "" })), ctx);
    expect((await json(bodyRes)).error.fieldErrors).toEqual({ name: "Please enter a name." });
  });

  it("unknown fields -> 400 without echoing the unknown key names", async () => {
    const res = await route(
      await post(JSON.stringify({ name: "x", evilKeyName123: 1 }), {}, "?otherKey456=1"),
      ctx,
    );
    expect(res.status).toBe(400);
    const text = JSON.stringify(await json(res));
    expect(text).toContain("Unknown fields are not allowed.");
    expect(text).not.toContain("evilKeyName123");
    expect(text).not.toContain("otherKey456");
  });

  it("repeated query parameters are rejected", async () => {
    const res = await route(await post(JSON.stringify({ name: "x" }), {}, "?limit=1&limit=2"), ctx);
    expect(res.status).toBe(400);
  });

  it.each([
    ["not JSON content type", "name=x", { "content-type": "application/x-www-form-urlencoded" }],
    ["invalid JSON", "{not json", {}],
    ["empty body", "", {}],
    ["too large", JSON.stringify({ name: "x".repeat(MAX_BODY_BYTES) }), {}],
  ])("%s -> 400", async (_label, body, headers) => {
    const res = await route(await post(body, headers), ctx);
    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe("VALIDATION_FAILED");
  });
});

describe("apiRoute: same-origin check for changes (CSRF)", () => {
  const change = apiRoute({ route: "/api/v1/change" }, async () => "changed");
  const req = async (method: string, headers: Record<string, string>) =>
    makeRequest("/api/v1/change", { method, headers, cookies: await signedIn() });

  it.each([
    ["POST", { origin: "https://evil.example" }],
    ["DELETE", { origin: "http://localhost:3000.evil.example" }],
    ["PATCH", { "sec-fetch-site": "cross-site" }],
    ["PUT", { "sec-fetch-site": "same-site" }],
  ])("%s from another site -> 403", async (method, headers) => {
    const res = await change(await req(method, headers), ctx);
    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe("FORBIDDEN");
  });

  it("allows same-origin changes and cross-site reads", async () => {
    const same = await change(
      await req("POST", { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" }),
      ctx,
    );
    expect(same.status).toBe(200);
    const read = await change(await req("GET", { origin: "https://evil.example" }), ctx);
    expect(read.status).toBe(200);
  });
});

describe("apiRoute: organization context (Stage 5 rules)", () => {
  const scoped = apiRoute(
    {
      route: "/api/v1/scoped",
      query: z.object({ org: z.string().optional() }),
      org: { slug: ({ query }) => query.org, permission: "members:view" },
    },
    async ({ org }) => ({ org }),
  );
  const call = async (search = "?org=northwind") =>
    scoped(makeRequest(`/api/v1/scoped${search}`, { cookies: await signedIn() }), ctx);

  it("passes the checked organization and asks for the configured permission", async () => {
    vi.mocked(evaluateOrgAccess).mockResolvedValue({
      status: "ok",
      user: { id: DB_USER_ID, sub: "s", email: "e", name: "n" },
      org: ORG,
      role: "admin",
    });
    const res = await call();
    expect(await json(res)).toEqual({ data: { org: { ...ORG, role: "admin" } } });
    const [session, slug, permission] = vi.mocked(evaluateOrgAccess).mock.calls[0];
    expect(session?.user.dbUserId).toBe(DB_USER_ID);
    expect([slug, permission]).toEqual(["northwind", "members:view"]);
  });

  it.each([
    ["not-found", 404, "NOT_FOUND", "Organization not found."],
    ["suspended", 403, "FORBIDDEN", "This organization is suspended."],
    ["forbidden", 403, "FORBIDDEN", "You do not have permission to do that."],
    ["unauthenticated", 401, "UNAUTHENTICATED", "Please sign in."],
  ] as const)("%s -> %i %s", async (status, http, code, message) => {
    vi.mocked(evaluateOrgAccess).mockResolvedValue({ status });
    const res = await call();
    expect(res.status).toBe(http);
    expect((await json(res)).error).toMatchObject({ code, message });
  });

  it("without a slug the handler gets org = null (optional) or a 400 (required)", async () => {
    expect(await json(await call(""))).toEqual({ data: { org: null } });
    expect(evaluateOrgAccess).not.toHaveBeenCalled();

    const required = apiRoute(
      {
        route: "/api/v1/req",
        query: z.object({ org: z.string().optional() }),
        org: { slug: ({ query }) => query.org, permission: "org:view", required: true },
      },
      async ({ org }) => org.slug,
    );
    const res = await required(makeRequest("/api/v1/req", { cookies: await signedIn() }), ctx);
    expect(res.status).toBe(400);
    expect((await json(res)).error.fieldErrors).toEqual({ org: "An organization is required." });
  });

  it("refuses organization context on public routes at definition time", () => {
    expect(() =>
      apiRoute(
        { route: "/x", auth: "none", org: { slug: () => "a", permission: "org:view" } },
        async () => null,
      ),
    ).toThrow(/requires auth/);
  });
});

describe("apiRoute: errors and responses", () => {
  const throwing = (error: unknown) =>
    apiRoute({ route: "/api/v1/boom" }, async () => {
      throw error;
    });
  const drizzle = (code: string) =>
    Object.assign(new Error('Failed query: select * from "users"\nparams: Sup3rS3cret'), {
      cause: Object.assign(new Error("db"), { code, constraint: "users_pkey" }),
    });

  it.each([
    [new ConflictError("That already exists."), 409, "CONFLICT"],
    [drizzle("42501"), 403, "FORBIDDEN"],
    [drizzle("23505"), 409, "CONFLICT"],
    [new TypeError("Cannot read 'password' of Sup3rS3cret"), 500, "INTERNAL"],
  ])("%s -> %i %s with only safe fields", async (error, status, code) => {
    const res = await throwing(error)(
      makeRequest("/api/v1/boom", { cookies: await signedIn() }),
      ctx,
    );
    expect(res.status).toBe(status);
    const body = await json(res);
    expect(body.error.code).toBe(code);
    expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId"]);
    const text = JSON.stringify(body);
    for (const bad of ["Sup3rS3cret", "select", "users_pkey", "password", " at "]) {
      expect(text).not.toContain(bad);
    }
  });

  it("success is { data } with Cache-Control: no-store (undefined becomes null)", async () => {
    const empty = apiRoute({ route: "/api/v1/empty" }, async () => undefined);
    const res = await empty(makeRequest("/api/v1/empty", { cookies: await signedIn() }), ctx);
    expect(await json(res)).toEqual({ data: null });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const err = await echo(makeRequest("/api/v1/test"), ctx);
    expect(err.headers.get("cache-control")).toBe("no-store");
  });
});

describe("apiRoute: logging", () => {
  it("one line per request with request ID, route, method, status, duration and user id", async () => {
    const { lines } = await captureLogs(async () =>
      echo(
        makeRequest("/api/v1/test", {
          cookies: await signedIn(),
          headers: { "x-request-id": "req-log-123456" },
        }),
        ctx,
      ),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "info",
      msg: "API request",
      requestId: "req-log-123456",
      route: "/api/v1/test",
      method: "GET",
      status: 200,
      userId: DB_USER_ID,
      durationMs: expect.any(Number),
    });
  });

  it("4xx: error code only; 5xx: the error at level error", async () => {
    const { lines: client } = await captureLogs(() => echo(makeRequest("/api/v1/test"), ctx));
    expect(client[0]).toMatchObject({ level: "info", status: 401, errorCode: "UNAUTHENTICATED" });
    expect(client[0].err).toBeUndefined();

    const boom = apiRoute({ route: "/api/v1/boom" }, async () => {
      throw new Error("kaput");
    });
    const { lines: server } = await captureLogs(async () =>
      boom(makeRequest("/api/v1/boom", { cookies: await signedIn() }), ctx),
    );
    expect(server[0]).toMatchObject({
      level: "error",
      msg: "API request failed",
      status: 500,
      err: { type: "Error", message: "kaput" },
    });
  });

  it("never logs session contents, tokens, cookies, request bodies or query values", async () => {
    const old = userSession({ accessTokenExpiresAt: now() + 10 });
    vi.mocked(refreshSession).mockResolvedValue({ ...old, accessToken: "renewed-access-token" });
    const cookies = await sessionCookie(old);
    const route = apiRoute(
      {
        route: "/api/v1/things",
        query: z.object({ q: z.string() }),
        body: z.object({ password: z.string(), note: z.string() }),
      },
      async ({ body }) => ({ ok: body.note.length }),
    );
    const { text } = await captureLogs(async () =>
      route(
        new NextRequest("http://localhost:3000/api/v1/things?q=private-search-term", {
          method: "POST",
          body: JSON.stringify({ password: "Sup3rS3cret!", note: "private-note-text" }),
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
            cookie: `${SESSION_COOKIE}=${cookies.ct_session}`,
          },
        }),
        ctx,
      ),
    );
    for (const secret of [
      cookies.ct_session,
      "synthetic-access-token",
      "synthetic-refresh-token",
      "renewed-access-token",
      TEST_USER.sub,
      TEST_USER.email,
      "Sup3rS3cret",
      "private-note-text",
      "private-search-term",
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});
