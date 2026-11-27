import { NextRequest } from "next/server";
import { sealSession, type Session } from "@/server/auth/session";

/** Synthetic users only. */
export const TEST_USER = {
  sub: "00000000-test-4000-8000-000000000001",
  email: "test.learner@example.com",
  name: "Test Learner",
};

export const now = () => Math.floor(Date.now() / 1000);

export function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    user: { ...TEST_USER },
    accessToken: "synthetic-access-token",
    refreshToken: "synthetic-refresh-token",
    accessTokenExpiresAt: now() + 3600,
    expiresAt: now() + 7 * 24 * 3600,
    ...overrides,
  };
}

/** A NextRequest with the given cookies (and optional headers / method). */
export function makeRequest(
  url: string,
  options: {
    cookies?: Record<string, string>;
    method?: string;
    headers?: Record<string, string>;
  } = {},
): NextRequest {
  const headers = new Headers(options.headers);
  const cookie = Object.entries(options.cookies ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  if (cookie) headers.set("cookie", cookie);
  return new NextRequest(new URL(url, "http://localhost:3000"), {
    method: options.method ?? "GET",
    headers,
  });
}

export async function sessionCookie(session: Session = makeSession()) {
  return { ct_session: await sealSession(session) };
}

/** Simple in-memory cookie jar implementing CookieReader + CookieWriter. */
export function makeJar(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const writes: { name: string; value: string; options: { maxAge: number } }[] = [];
  return {
    store,
    writes,
    get: (name: string) => (store.has(name) ? { name, value: store.get(name)! } : undefined),
    getAll: () => [...store].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string, options: { maxAge: number }) => {
      writes.push({ name, value, options });
      if (options.maxAge === 0) store.delete(name);
      else store.set(name, value);
    },
  };
}

/** Fake Cognito token response (shape of openid-client's TokenEndpointResponse + helpers). */
export function fakeTokens(
  opts: {
    claims?: Record<string, unknown> | undefined;
    refreshToken?: string;
    accessToken?: string;
    expiresIn?: number;
  } = {},
) {
  const claims =
    "claims" in opts
      ? opts.claims
      : { sub: TEST_USER.sub, email: TEST_USER.email, name: TEST_USER.name };
  return {
    access_token: opts.accessToken ?? "new-access-token",
    refresh_token: opts.refreshToken,
    token_type: "bearer",
    expires_in: opts.expiresIn ?? 3600,
    claims: () => claims,
    expiresIn: () => opts.expiresIn ?? 3600,
    // `never` fits both authorizationCodeGrant and refreshTokenGrant results (test-only fake).
  } as never;
}

/** Parses all Set-Cookie headers of a response into { name: { value, attrs } }. */
export function setCookies(response: Response) {
  const out: Record<string, { value: string; raw: string }> = {};
  for (const raw of response.headers.getSetCookie()) {
    const [pair] = raw.split(";");
    const i = pair.indexOf("=");
    out[pair.slice(0, i)] = { value: pair.slice(i + 1), raw };
  }
  return out;
}
