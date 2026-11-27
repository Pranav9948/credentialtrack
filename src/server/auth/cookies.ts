import { env } from "@/lib/env";

/**
 * Cookie names, options and helpers shared by route handlers, the proxy and server actions.
 *
 * On HTTPS the names use the "__Host-" prefix, which makes browsers enforce: Secure, Path=/,
 * and no Domain (the cookie can never be shared with or set by another subdomain).
 * On http://localhost (development) the prefix and Secure flag are dropped.
 */
export const isSecure = env.NEXT_PUBLIC_APP_URL.startsWith("https://");
const prefix = isSecure ? "__Host-" : "";

export const SESSION_COOKIE = `${prefix}ct_session`;
export const FLOW_COOKIE = `${prefix}ct_auth_flow`;

/** Browsers allow ~4096 bytes per cookie; keep each chunk well below that. */
const CHUNK_SIZE = 3800;
const MAX_CHUNKS = 4;

export interface CookieOptions {
  httpOnly: true;
  secure: boolean;
  sameSite: "lax";
  path: "/";
  maxAge: number;
}

export function cookieOptions(maxAgeSeconds: number): CookieOptions {
  return { httpOnly: true, secure: isSecure, sameSite: "lax", path: "/", maxAge: maxAgeSeconds };
}

/** Minimal read interface: NextRequest.cookies and next/headers cookies() both match it. */
export interface CookieReader {
  get(name: string): { value: string } | undefined;
  getAll(): { name: string; value: string }[];
}

/** Minimal write interface: NextResponse.cookies and next/headers cookies() both match it. */
export interface CookieWriter {
  set(name: string, value: string, options: CookieOptions): unknown;
}

const chunkName = (name: string, index: number) => `${name}.${index}`;

/** Reads a cookie that may have been split into chunks (name.0, name.1, ...). */
export function readChunkedCookie(reader: CookieReader, name: string): string | undefined {
  const whole = reader.get(name)?.value;
  if (whole) return whole;

  const parts: string[] = [];
  for (let i = 0; i < MAX_CHUNKS; i++) {
    const part = reader.get(chunkName(name, i))?.value;
    if (!part) break;
    parts.push(part);
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

/**
 * Writes a cookie, splitting it into chunks if it is too large for one cookie, and removes
 * any leftover chunks from a previous, larger value.
 */
export function writeChunkedCookie(
  writer: CookieWriter,
  reader: CookieReader,
  name: string,
  value: string,
  maxAgeSeconds: number,
): void {
  const options = cookieOptions(maxAgeSeconds);
  const existing = new Set(reader.getAll().map((c) => c.name));
  const written = new Set<string>();

  if (value.length <= CHUNK_SIZE) {
    writer.set(name, value, options);
    written.add(name);
  } else {
    const count = Math.ceil(value.length / CHUNK_SIZE);
    if (count > MAX_CHUNKS) throw new Error(`Cookie ${name} is too large (${value.length} bytes)`);
    for (let i = 0; i < count; i++) {
      const part = value.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      writer.set(chunkName(name, i), part, options);
      written.add(chunkName(name, i));
    }
  }

  for (const old of [name, ...Array.from({ length: MAX_CHUNKS }, (_, i) => chunkName(name, i))]) {
    if (existing.has(old) && !written.has(old)) writer.set(old, "", cookieOptions(0));
  }
}

/** Deletes a (possibly chunked) cookie. */
export function deleteChunkedCookie(writer: CookieWriter, reader: CookieReader, name: string) {
  const existing = new Set(reader.getAll().map((c) => c.name));
  for (const old of [name, ...Array.from({ length: MAX_CHUNKS }, (_, i) => chunkName(name, i))]) {
    if (existing.has(old)) writer.set(old, "", cookieOptions(0));
  }
}
