import { CertificateIcon, CheckIcon, ClockIcon, LogoMark } from "./icons";

/**
 * Static, illustrative preview of the staff workspace for the hero section.
 * Uses fictional sample data only (labelled as such) - no real customers or statistics.
 * The menu mirrors the real coordinator menu (src/components/org-nav.tsx).
 */
const MENU = ["Overview", "Programs", "Cohorts", "Certificates", "Reports"] as const;

const LEARNERS = [
  { name: "Learner A", progress: "w-full", label: "100%", status: "Eligible", tone: "ok" },
  { name: "Learner B", progress: "w-[78%]", label: "78%", status: "In progress", tone: "info" },
  { name: "Learner C", progress: "w-[52%]", label: "52%", status: "Ready to assess", tone: "warn" },
] as const;

const TONES = {
  ok: "bg-brand-50 text-brand-800 ring-brand-200",
  info: "bg-sky-50 text-sky-800 ring-sky-200",
  warn: "bg-amber-50 text-amber-800 ring-amber-200",
} as const;

export function DashboardPreview() {
  return (
    <figure className="relative isolate mx-auto w-full max-w-2xl xl:max-w-none">
      {/* Soft backdrop behind the window */}
      <div
        aria-hidden="true"
        className="absolute -inset-4 -z-10 rounded-[2rem] bg-gradient-to-br from-brand-100/70 via-white to-sky-100/60 blur-2xl sm:-inset-6"
      />

      <div
        role="img"
        aria-label="Illustrative preview of the Credenza staff workspace: a cohort overview with learner progress, learners ready for assessment and a recently issued certificate. Sample data."
        className="overflow-hidden rounded-card border border-[var(--ui-border)] bg-white shadow-elevated"
      >
        {/* Window bar */}
        <div className="flex items-center gap-2 border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] px-4 py-2.5">
          <span className="size-2.5 rounded-full bg-slate-300" />
          <span className="size-2.5 rounded-full bg-slate-300" />
          <span className="size-2.5 rounded-full bg-slate-300" />
          <span className="ml-3 truncate rounded-md bg-white px-2.5 py-0.5 text-[11px] text-slate-500 ring-1 ring-[var(--ui-border)]">
            Cohort overview
          </span>
        </div>

        <div className="flex">
          {/* Sidebar */}
          <div className="hidden w-40 shrink-0 flex-col gap-1 border-r border-[var(--ui-border)] bg-[var(--ui-surface-muted)] p-3 sm:flex">
            <div className="mb-2 flex items-center gap-2 px-1.5">
              <LogoMark className="size-5 text-brand-700" />
              <span className="text-xs font-semibold text-slate-800">Credenza</span>
            </div>
            {MENU.map((item) => (
              <span
                key={item}
                className={`rounded-md px-2 py-1.5 text-xs ${
                  item === "Cohorts"
                    ? "bg-white font-medium text-brand-800 shadow-card ring-1 ring-[var(--ui-border)]"
                    : "text-slate-600"
                }`}
              >
                {item}
              </span>
            ))}
          </div>

          {/* Main */}
          <div className="min-w-0 flex-1 p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-[11px] font-medium tracking-wide text-slate-500 uppercase">
                  Sample program
                </p>
                <p className="truncate text-sm font-semibold text-slate-900">
                  Clinical Skills Certificate · Spring cohort
                </p>
              </div>
              <span className="rounded-full bg-brand-50 px-2 py-0.5 text-[11px] font-medium text-brand-800 ring-1 ring-brand-200">
                Active
              </span>
            </div>

            <div className="mt-4 grid grid-cols-3 gap-2 sm:gap-3">
              {[
                { k: "Learners", v: "12" },
                { k: "Approved", v: "148h" },
                { k: "Certificates", v: "4" },
              ].map((s) => (
                <div
                  key={s.k}
                  className="rounded-lg border border-[var(--ui-border)] bg-white p-2.5 sm:p-3"
                >
                  <p className="truncate text-[10px] text-slate-500 sm:text-[11px]">{s.k}</p>
                  <p className="mt-0.5 text-base font-semibold text-slate-900 sm:text-lg">{s.v}</p>
                </div>
              ))}
            </div>

            <div className="mt-4 rounded-lg border border-[var(--ui-border)]">
              <p className="border-b border-[var(--ui-border)] px-3 py-2 text-[11px] font-semibold text-slate-700">
                Learner progress
              </p>
              <ul className="divide-y divide-[var(--ui-border)]">
                {LEARNERS.map((l) => (
                  <li key={l.name} className="flex items-center gap-3 px-3 py-2.5">
                    <span className="w-16 shrink-0 truncate text-xs text-slate-700">{l.name}</span>
                    <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-100">
                      <span className={`block h-full rounded-full bg-brand-600 ${l.progress}`} />
                    </span>
                    <span className="w-8 shrink-0 text-right text-[11px] text-slate-500 tabular-nums">
                      {l.label}
                    </span>
                    <span
                      className={`hidden shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 min-[400px]:inline ${TONES[l.tone]}`}
                    >
                      {l.status}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="mt-4 grid gap-2 sm:gap-3">
              <div className="flex items-center gap-2.5 rounded-lg border border-[var(--ui-border)] p-2.5">
                <span className="grid size-8 shrink-0 place-items-center rounded-md bg-amber-50 text-amber-700">
                  <ClockIcon className="size-4" />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-xs font-medium text-slate-800">
                    3 learners
                  </span>
                  <span className="block truncate text-[11px] text-slate-500">
                    Ready for assessment
                  </span>
                </span>
              </div>
              <div className="flex items-center gap-2.5 rounded-lg border border-[var(--ui-border)] p-2.5">
                <span className="grid size-8 shrink-0 place-items-center rounded-md bg-brand-50 text-brand-700">
                  <CertificateIcon className="size-4" />
                </span>
                <span className="min-w-0">
                  <span className="flex items-center gap-1 truncate text-xs font-medium text-slate-800">
                    Certificate issued
                    <CheckIcon className="size-3.5 text-brand-700" />
                  </span>
                  <span className="block truncate text-[11px] text-slate-500">
                    Verifiable with its code
                  </span>
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <figcaption className="mt-3 text-center text-xs text-[var(--ui-text-subtle)]">
        Illustrative preview with sample data.
      </figcaption>
    </figure>
  );
}
