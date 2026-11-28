/**
 * Organization URL names ("slugs"), e.g. "northwind" in /org/northwind.
 * Same rule as the database CHECK constraint organizations_slug_format:
 * 3-40 characters, lowercase letters/digits/hyphens, no leading/trailing or double hyphen.
 */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

/** Lowercases and validates a slug from a URL; returns null if it cannot be valid. */
export function normalizeSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const slug = value.trim().toLowerCase();
  return SLUG_PATTERN.test(slug) && !slug.includes("--") ? slug : null;
}
