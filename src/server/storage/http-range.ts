/**
 * HTTP Range requests (RFC 9110) for the local video player route: ONE range only, and never
 * more than MAX_RANGE_BYTES per response, so a 200 MB video is never read at once.
 */

/** The largest piece sent for an open-ended range ("bytes=1000-"): the player asks for more. */
export const MAX_RANGE_BYTES = 4 * 1024 * 1024;

/**
 * One byte range from a Range header, as [start, end) within a file of `size` bytes.
 * null = no usable Range header (send the whole file); "unsatisfiable" = 416.
 */
export function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null; // malformed or multi-range
  let start: number;
  let end: number; // exclusive
  if (match[1] === "") {
    const suffix = Number(match[2]); // the last N bytes
    if (!Number.isSafeInteger(suffix) || suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size;
  } else {
    start = Number(match[1]);
    if (!Number.isSafeInteger(start) || start >= size) return "unsatisfiable";
    end =
      match[2] === ""
        ? Math.min(size, start + MAX_RANGE_BYTES)
        : Math.min(size, Number(match[2]) + 1);
    if (!Number.isSafeInteger(end) || end <= start) return "unsatisfiable";
  }
  return { start, end: Math.min(end, start + MAX_RANGE_BYTES) };
}
