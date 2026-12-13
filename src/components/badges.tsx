/**
 * Status and role badges shared across pages, so every status looks the same.
 * Colour is never the only signal: each badge also has a text label.
 */
type Tone = "success" | "warning" | "neutral" | "brand" | "info" | "danger";

const TONES: Record<Tone, { badge: string; dot: string }> = {
  success: {
    badge:
      "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:ring-emerald-900",
    dot: "bg-emerald-500",
  },
  warning: {
    badge:
      "bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:ring-amber-900",
    dot: "bg-amber-500",
  },
  neutral: {
    badge:
      "bg-slate-100 text-slate-700 ring-slate-200 dark:bg-slate-800/70 dark:text-slate-200 dark:ring-slate-700",
    dot: "bg-slate-400",
  },
  info: {
    badge:
      "bg-sky-50 text-sky-800 ring-sky-200 dark:bg-sky-950/60 dark:text-sky-200 dark:ring-sky-900",
    dot: "bg-sky-500",
  },
  danger: {
    badge:
      "bg-red-50 text-red-800 ring-red-200 dark:bg-red-950/60 dark:text-red-200 dark:ring-red-900",
    dot: "bg-red-500",
  },
  brand: {
    badge:
      "bg-brand-50 text-brand-800 ring-brand-200 dark:bg-brand-950 dark:text-brand-200 dark:ring-brand-800",
    dot: "bg-brand-500",
  },
};

export function Badge({
  tone,
  dot = false,
  children,
}: {
  tone: Tone;
  dot?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${TONES[tone].badge}`}
    >
      {dot && <span aria-hidden="true" className={`size-1.5 rounded-full ${TONES[tone].dot}`} />}
      {children}
    </span>
  );
}

/** Organization status: active / suspended. */
export function StatusBadge({ status }: { status: "active" | "suspended" }) {
  const active = status === "active";
  return (
    <Badge tone={active ? "success" : "warning"} dot>
      {active ? "Active" : "Suspended"}
    </Badge>
  );
}

/** Membership status: active / disabled. */
export function MemberStatusBadge({ status }: { status: string }) {
  return status === "disabled" ? (
    <Badge tone="neutral" dot>
      Disabled
    </Badge>
  ) : (
    <Badge tone="success" dot>
      Active
    </Badge>
  );
}

/** Organization role (owner, admin, coordinator, assessor, learner). */
export function RoleBadge({ role }: { role: string }) {
  return (
    <Badge tone={role === "owner" || role === "admin" ? "brand" : "neutral"}>
      <span className="capitalize">{role}</span>
    </Badge>
  );
}

const TRAINING_TONES: Record<string, Tone> = {
  active: "success",
  planned: "info",
  completed: "neutral",
  cancelled: "danger",
  archived: "neutral",
};

/** Program status (active / archived) or cohort status (planned / active / completed / cancelled). */
export function TrainingStatusBadge({ status }: { status: string }) {
  return (
    <Badge tone={TRAINING_TONES[status] ?? "neutral"} dot>
      <span className="capitalize">{status}</span>
    </Badge>
  );
}
