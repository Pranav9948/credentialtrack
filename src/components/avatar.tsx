/**
 * Decorative initials (no images are stored for users or organizations).
 * Always aria-hidden: the name itself is shown as text next to it.
 */
export function initialsOf(name: string, fallback?: string | null): string {
  const source = name.trim() || fallback?.trim() || "?";
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : source.slice(0, 2)).toUpperCase();
}

const SIZES = {
  sm: "size-9 text-xs",
  md: "size-11 text-sm",
  lg: "size-14 text-lg",
} as const;

export function Avatar({
  name,
  fallback,
  size = "sm",
  shape = "circle",
}: {
  name: string;
  /** Used when the name is empty (for example the email). */
  fallback?: string | null;
  size?: keyof typeof SIZES;
  /** circle = person, square = organization. */
  shape?: "circle" | "square";
}) {
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center font-semibold ring-1 ${SIZES[size]} ${
        shape === "circle"
          ? "rounded-full bg-brand-50 text-brand-800 ring-brand-100 dark:bg-brand-950 dark:text-brand-200 dark:ring-brand-900"
          : "rounded-control bg-slate-100 text-slate-700 ring-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-700"
      }`}
    >
      {initialsOf(name, fallback)}
    </span>
  );
}
