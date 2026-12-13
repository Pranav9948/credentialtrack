import Link from "next/link";
import { Suspense } from "react";
import { AuthActions, AuthActionsPlaceholder } from "./auth-actions";
import { AUTH_LINKS, BRAND, SECTIONS } from "./brand";
import { DashboardPreview } from "./dashboard-preview";
import {
  AssessmentIcon,
  AssessorIcon,
  AuditIcon,
  BuildingIcon,
  CertificateIcon,
  CheckIcon,
  CohortsIcon,
  CoordinatorIcon,
  CoursesIcon,
  ClockIcon,
  KeyIcon,
  LearnerIcon,
  LockIcon,
  PlatformIcon,
  ProgramsIcon,
  SeparationIcon,
  VerifyIcon,
} from "./icons";
import { BrandLink } from "./landing-header";

const container = "mx-auto w-full max-w-landing px-5 sm:px-8";

function SectionHeading({
  id,
  eyebrow,
  title,
  intro,
  inverse = false,
}: {
  id: string;
  eyebrow: string;
  title: string;
  intro: string;
  inverse?: boolean;
}) {
  return (
    <div className="mx-auto max-w-2xl text-center">
      <p
        className={`text-sm font-semibold tracking-wide ${inverse ? "text-brand-300" : "text-brand-700"}`}
      >
        {eyebrow}
      </p>
      <h2
        id={id}
        className={`mt-3 text-title font-semibold text-balance ${inverse ? "text-white" : "text-[var(--ui-text)]"}`}
      >
        {title}
      </h2>
      <p
        className={`mt-4 text-base text-pretty sm:text-lg ${inverse ? "text-slate-300" : "text-[var(--ui-text-muted)]"}`}
      >
        {intro}
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Hero                                                                                        */
/* ------------------------------------------------------------------------------------------ */

const HERO_POINTS = [
  "Role-based access for every team",
  "Each organization's data kept separate",
  "Certificates anyone can verify",
] as const;

export function Hero() {
  return (
    <section aria-labelledby="hero-title" className="relative overflow-hidden">
      <div
        aria-hidden="true"
        className="landing-grid absolute inset-0 -z-10 [mask-image:radial-gradient(ellipse_at_top,black_30%,transparent_75%)]"
      />
      <div
        className={`${container} grid items-center gap-14 pt-14 pb-20 sm:pt-20 lg:pt-24 lg:pb-28 xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] xl:gap-12`}
      >
        <div className="max-w-2xl">
          <p className="inline-flex items-center gap-2 rounded-full border border-brand-200 bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-800 sm:text-sm">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-brand-600" />
            {BRAND.tagline}
          </p>
          <h1
            id="hero-title"
            className="mt-6 text-display font-semibold text-balance text-[var(--ui-text)]"
          >
            Everything your organization needs to manage professional credentials.
          </h1>
          <p className="mt-6 max-w-xl text-lg text-pretty text-[var(--ui-text-muted)] sm:text-xl">
            Manage training programs, learner progress, assessments, evidence and certifications
            through one connected platform.
          </p>

          <div className="mt-9 flex flex-col gap-4 min-[420px]:flex-row min-[420px]:items-center">
            <Suspense fallback={<AuthActionsPlaceholder variant="hero" />}>
              <AuthActions variant="hero" />
            </Suspense>
          </div>
          <a
            href="#product"
            className="group mt-3 inline-flex min-h-11 items-center gap-1.5 rounded-control text-sm font-semibold text-brand-700 hover:text-brand-800"
          >
            Explore the platform
            <span aria-hidden="true" className="transition-transform group-hover:translate-x-0.5">
              →
            </span>
          </a>

          <ul className="mt-10 grid gap-3 text-sm text-[var(--ui-text-muted)] sm:grid-cols-3 sm:gap-4">
            {HERO_POINTS.map((p) => (
              <li key={p} className="flex items-start gap-2">
                <CheckIcon className="mt-0.5 size-4 shrink-0 text-brand-600" />
                <span>{p}</span>
              </li>
            ))}
          </ul>
        </div>

        <DashboardPreview />
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Platform capabilities                                                                       */
/* ------------------------------------------------------------------------------------------ */

const CAPABILITIES = [
  {
    icon: ProgramsIcon,
    title: "Training program management",
    text: "Define programs with their credential requirements and certificate settings in one place.",
    span: "lg:col-span-3",
  },
  {
    icon: CoursesIcon,
    title: "Courses and modules",
    text: "Structure each program into ordered courses and modules, with learning materials attached.",
    span: "lg:col-span-3",
  },
  {
    icon: CohortsIcon,
    title: "Cohorts and learners",
    text: "Run cohorts with start and end dates, assign trainers and manage learner enrolments.",
    span: "lg:col-span-3",
  },
  {
    icon: ClockIcon,
    title: "Progress from course materials",
    text: "Learners work through files and videos in order; a course completes automatically when every material is done.",
    span: "lg:col-span-3",
  },
  {
    icon: AssessmentIcon,
    title: "Trainer assessments",
    text: "When the courses are done, the learner asks for an assessment; the trainer writes the questions, marks the answers and sets the passing marks.",
    span: "lg:col-span-4",
  },
  {
    icon: CertificateIcon,
    title: "Eligibility and certificates",
    text: "A certificate is issued automatically when the learner passes, tracked to expiry and, if needed, revoked.",
    span: "lg:col-span-4",
  },
  {
    icon: AuditIcon,
    title: "Compliance and audit trails",
    text: "Key actions are recorded, and reports export to CSV, PDF or a learner evidence pack.",
    span: "sm:col-span-2 lg:col-span-4",
  },
] as const;

export function Capabilities() {
  return (
    <section
      aria-labelledby="product-title"
      id="product"
      className="scroll-mt-20 border-t border-[var(--ui-border)] bg-[var(--ui-surface-muted)] py-20 sm:py-28"
    >
      <div className={container}>
        <SectionHeading
          id="product-title"
          eyebrow="Platform"
          title="One platform for the whole credential lifecycle"
          intro="From the first program design to the final certificate, every step of professional training lives in one connected system."
        />
        <ul className="mt-14 grid gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-12">
          {CAPABILITIES.map(({ icon: Icon, title, text, span }) => (
            <li key={title} className={`ui-card ui-card-interactive p-6 sm:p-7 ${span}`}>
              <span className="grid size-11 place-items-center rounded-control bg-brand-50 text-brand-700 ring-1 ring-brand-100">
                <Icon className="size-[22px]" />
              </span>
              <h3 className="mt-5 text-base font-semibold text-[var(--ui-text)]">{title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-[var(--ui-text-muted)]">{text}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* How it works                                                                                */
/* ------------------------------------------------------------------------------------------ */

const STEPS = [
  { title: "Create a training program", text: "Courses, modules, assessments and requirements." },
  { title: "Enrol learners into cohorts", text: "Set dates, assign trainers, add learners." },
  { title: "Study the course materials", text: "Courses complete when all materials are done." },
  {
    title: "Complete assessments",
    text: "Trainers record scored attempts once learners are ready.",
  },
  { title: "Verify credential requirements", text: "Eligibility is checked automatically." },
  { title: "Issue certificates", text: "PDF certificates with a verification code." },
] as const;

export function HowItWorks() {
  return (
    <section aria-labelledby="how-title" id="how-it-works" className="scroll-mt-20 py-20 sm:py-28">
      <div className={container}>
        <SectionHeading
          id="how-title"
          eyebrow="How it works"
          title="From program design to certificate in six steps"
          intro="A clear, repeatable workflow that every role in your organization can follow."
        />
        <ol className="landing-steps relative mt-14 grid gap-0 md:grid-cols-3 md:gap-x-6 md:gap-y-10 lg:grid-cols-6 lg:gap-4">
          {STEPS.map((s, i) => (
            <li key={s.title} className="landing-step relative flex gap-5 pb-10 md:block md:pb-0">
              <span className="relative z-10 grid size-11 shrink-0 place-items-center rounded-full border border-brand-200 bg-white text-sm font-semibold text-brand-700 shadow-card">
                {i + 1}
              </span>
              <div className="min-w-0 pt-2 md:mt-5 md:pt-0">
                <h3 className="text-base font-semibold text-[var(--ui-text)]">{s.title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-[var(--ui-text-muted)]">
                  {s.text}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Who uses Credenza                                                                           */
/* ------------------------------------------------------------------------------------------ */

const ROLES = [
  {
    icon: BuildingIcon,
    title: "Organization administrators",
    points: [
      "Invite staff and learners with the right role",
      "Keep organization settings up to date",
      "Follow every program, cohort and certificate",
    ],
    span: "lg:col-span-2",
  },
  {
    icon: CoordinatorIcon,
    title: "Training coordinators",
    points: [
      "Build programs, courses and assessments",
      "Run cohorts and manage enrolments",
      "Issue certificates and export reports",
    ],
    span: "lg:col-span-2",
  },
  {
    icon: AssessorIcon,
    title: "Trainers and assessors",
    points: [
      "See which learners are ready for assessment",
      "Record exams and practicals for assigned cohorts",
      "Mark practical sessions and courses complete",
    ],
    span: "lg:col-span-2",
  },
  {
    icon: LearnerIcon,
    title: "Learners and clinicians",
    points: [
      "Study course materials and videos in order",
      "Follow progress towards each requirement",
      "Download certificates and evidence packs",
    ],
    span: "lg:col-span-3",
  },
  {
    icon: PlatformIcon,
    title: "Platform administrators",
    points: [
      "Set up organizations for training providers",
      "Suspend or reactivate an organization",
      "Read-only, audited view of members",
    ],
    span: "sm:col-span-2 lg:col-span-3",
  },
] as const;

export function Roles() {
  return (
    <section
      aria-labelledby="solutions-title"
      id="solutions"
      className="scroll-mt-20 border-y border-[var(--ui-border)] bg-[var(--ui-surface-muted)] py-20 sm:py-28"
    >
      <div className={container}>
        <SectionHeading
          id="solutions-title"
          eyebrow="Solutions"
          title="Built for everyone involved in professional training"
          intro="Each person works with the tools and records that match their role."
        />
        <ul className="mt-14 grid gap-4 sm:grid-cols-2 sm:gap-5 lg:grid-cols-6">
          {ROLES.map(({ icon: Icon, title, points, span }) => (
            <li key={title} className={`ui-card p-6 sm:p-7 ${span}`}>
              <div className="flex items-center gap-3">
                <span className="grid size-10 shrink-0 place-items-center rounded-control bg-slate-900 text-white">
                  <Icon className="size-5" />
                </span>
                <h3 className="text-base font-semibold text-[var(--ui-text)]">{title}</h3>
              </div>
              <ul className="mt-5 space-y-2.5">
                {points.map((p) => (
                  <li key={p} className="flex gap-2.5 text-sm text-[var(--ui-text-muted)]">
                    <CheckIcon className="mt-0.5 size-4 shrink-0 text-brand-600" />
                    <span>{p}</span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Security                                                                                    */
/* ------------------------------------------------------------------------------------------ */

// Every statement here is implemented in this codebase (see the final report for sources).
const SECURITY = [
  {
    icon: SeparationIcon,
    title: "Organization-level data separation",
    text: "Each organization's records are separated by row-level security policies enforced in the database itself, on every table.",
  },
  {
    icon: KeyIcon,
    title: "Role-based access",
    text: "Owners, admins, coordinators, assessors and learners each have a defined set of permissions, checked on the server and again in the database.",
  },
  {
    icon: AuditIcon,
    title: "Auditability",
    text: "Membership changes, course completions, assessment results, certificate events and administrator views are recorded in audit history.",
  },
  {
    icon: LockIcon,
    title: "Controlled access to records",
    text: "Learners see only their own records. Certificate and file downloads use short-lived links, checked again on every request.",
  },
  {
    icon: CheckIcon,
    title: "Secure authentication",
    text: "Sign-in runs through Amazon Cognito, and invitations can only be accepted with the matching verified email address.",
  },
  {
    icon: VerifyIcon,
    title: "Public certificate verification",
    text: "Anyone can confirm whether a certificate is valid, expired or revoked using the code printed on it.",
  },
] as const;

export function Security() {
  return (
    <section
      aria-labelledby="security-title"
      id="security"
      className="scroll-mt-20 bg-slate-950 py-20 sm:py-28"
    >
      <div className={container}>
        <SectionHeading
          id="security-title"
          eyebrow="Security"
          title="Designed to keep training records in the right hands"
          intro="Access control is built into the platform's foundations, not added as an afterthought."
          inverse
        />
        <ul className="mt-14 grid gap-px overflow-hidden rounded-card border border-white/10 bg-white/10 sm:grid-cols-2 lg:grid-cols-3">
          {SECURITY.map(({ icon: Icon, title, text }) => (
            <li key={title} className="bg-slate-950 p-6 sm:p-8">
              <span className="grid size-10 place-items-center rounded-control bg-white/5 text-brand-300 ring-1 ring-white/10">
                <Icon className="size-5" />
              </span>
              <h3 className="mt-5 text-base font-semibold text-white">{title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-300">{text}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Final call to action                                                                        */
/* ------------------------------------------------------------------------------------------ */

export function FinalCta() {
  return (
    <section aria-labelledby="cta-title" className="py-20 sm:py-28">
      <div className={container}>
        <div className="relative isolate overflow-hidden rounded-[1.5rem] bg-brand-800 px-6 py-14 text-center shadow-elevated sm:px-12 sm:py-20">
          <div
            aria-hidden="true"
            className="absolute inset-0 -z-10 bg-[radial-gradient(60%_80%_at_50%_0%,rgb(255_255_255/0.14),transparent)]"
          />
          <h2
            id="cta-title"
            className="mx-auto max-w-2xl text-title font-semibold text-balance text-white"
          >
            Bring your training and credential workflows together.
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-base text-pretty text-brand-100 sm:text-lg">
            Replace scattered spreadsheets with one connected record of training, assessment and
            certification for your organization.
          </p>
          <div className="mt-9 flex flex-col items-center justify-center gap-3 min-[420px]:flex-row">
            <Suspense fallback={<AuthActionsPlaceholder variant="cta" />}>
              <AuthActions variant="cta" />
            </Suspense>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Footer                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export function LandingFooter() {
  const linkClass =
    "rounded-control text-sm text-[var(--ui-text-muted)] transition-colors hover:text-[var(--ui-text)]";
  return (
    <footer className="border-t border-[var(--ui-border)] bg-white">
      <div className={`${container} grid gap-10 py-14 md:grid-cols-[1.4fr_1fr_1fr]`}>
        <div>
          <BrandLink />
          <p className="mt-3 text-sm font-medium text-[var(--ui-text)]">{BRAND.tagline}</p>
          <p className="mt-2 max-w-sm text-sm text-[var(--ui-text-muted)]">
            Training, assessment and certification management for training providers.
          </p>
        </div>
        <nav aria-label="Footer">
          <h2 className="text-sm font-semibold text-[var(--ui-text)]">Explore</h2>
          <ul className="mt-4 space-y-3">
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <a href={`#${s.id}`} className={linkClass}>
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div>
          <h2 className="text-sm font-semibold text-[var(--ui-text)]">Access</h2>
          <ul className="mt-4 space-y-3">
            <li>
              <a href={AUTH_LINKS.signIn} className={linkClass}>
                Sign in
              </a>
            </li>
            <li>
              <a href={AUTH_LINKS.signUp} className={linkClass}>
                Create account
              </a>
            </li>
            <li>
              <Link href="/verify" className={linkClass}>
                Verify a certificate
              </Link>
            </li>
          </ul>
        </div>
      </div>
      <div className="border-t border-[var(--ui-border)]">
        <p className={`${container} py-6 text-xs text-[var(--ui-text-subtle)]`}>
          © {BRAND.name}. All rights reserved.
        </p>
      </div>
    </footer>
  );
}
