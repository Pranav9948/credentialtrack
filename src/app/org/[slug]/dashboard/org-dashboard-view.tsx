import Link from "next/link";
import { OrgNav, type OrgNavItem } from "@/components/org-nav";
import { OrgSectionIcon } from "@/components/org-section-icons";
import type { MemberRole } from "@/server/authz/permissions";

/** What each section card says (only the sections the role may use are shown). */
const DESCRIPTIONS: Record<string, string> = {
  programs: "Programs, courses, materials, cohorts and enrollments.",
  cohorts: "All cohorts of the organization, with status, dates, learners and trainers.",
  certificates: "The certificate register, with status filters for expiring certificates.",
  reports: "Reporting dashboard with filters and exports.",
  "my-training": "Your programs and course materials, in order.",
  "my-progress": "Your progress toward each program's requirements.",
  "my-certificates": "Your certificates in this organization, with downloads.",
  "my-report": "A summary of your enrollments, assessments and certificates.",
  staff: "Owners, admins, coordinators and assessors: invite, change roles, remove.",
  members: "Everyone in the organization, including learners.",
  settings: "Organization name and contact details.",
};

/** Cards are grouped so the page reads top-down: training work, own learning, administration. */
const GROUPS: { title: string; keys: string[] }[] = [
  { title: "Training", keys: ["programs", "cohorts", "certificates", "reports"] },
  {
    title: "My learning",
    keys: ["my-training", "my-progress", "my-certificates", "my-report"],
  },
  { title: "People and administration", keys: ["staff", "members", "settings"] },
];

/** Presentational part of /org/[slug]/dashboard (the permission check stays in page.tsx). */
export function OrgDashboardView({
  slug,
  name,
  role,
  sections,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  /** Already filtered by role (navItemsFor), without "overview". */
  sections: OrgNavItem[];
}) {
  const byKey = new Map(sections.map((s) => [s.key, s]));
  const grouped = GROUPS.map((g) => ({
    title: g.title,
    items: g.keys.flatMap((k) => byKey.get(k) ?? []),
  })).filter((g) => g.items.length > 0);
  // Anything not in a group (a future section) still gets a card.
  const known = new Set(GROUPS.flatMap((g) => g.keys));
  const other = sections.filter((s) => !known.has(s.key));
  if (other.length > 0) grouped.push({ title: "More", items: other });

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={slug} name={name} role={role} current="overview" />
      {sections.length === 0 ? (
        <div className="ui-card flex flex-col items-center gap-3 px-6 py-12 text-center">
          <span
            aria-hidden="true"
            className="flex size-12 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
          >
            <OrgSectionIcon name="overview" className="size-6" />
          </span>
          <p className="max-w-md text-sm text-[var(--ui-text-muted)]">
            Your training will appear here in a later step.
          </p>
        </div>
      ) : (
        grouped.map((g) => (
          <section key={g.title} aria-label={g.title} className="flex flex-col gap-3">
            <h2 className="text-xs font-semibold tracking-wider text-[var(--ui-text-subtle)] uppercase">
              {g.title}
            </h2>
            <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {g.items.map((item) => (
                <li key={item.key}>
                  <Link
                    href={`/org/${slug}/${item.path}`}
                    className="group ui-card ui-card-interactive flex h-full flex-col gap-3 p-5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-focus)]"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span
                        aria-hidden="true"
                        className="flex size-10 items-center justify-center rounded-control bg-brand-50 text-brand-700 ring-1 ring-brand-100 dark:bg-brand-950 dark:text-brand-300 dark:ring-brand-900"
                      >
                        <OrgSectionIcon name={item.key} className="size-5" />
                      </span>
                      <span
                        aria-hidden="true"
                        className="text-[var(--ui-text-subtle)] transition-transform group-hover:translate-x-0.5 group-hover:text-brand-700 motion-reduce:transition-none dark:group-hover:text-brand-300"
                      >
                        →
                      </span>
                    </div>
                    <div>
                      <h3 className="font-semibold text-[var(--ui-text)]">{item.label}</h3>
                      <p className="mt-1 text-sm leading-relaxed text-[var(--ui-text-muted)]">
                        {DESCRIPTIONS[item.key] ?? ""}
                      </p>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
