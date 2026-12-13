import { Avatar } from "@/components/avatar";
import { ProfileForm } from "./profile-form";

/** Presentational part of /profile (the session check stays in page.tsx). */
export function ProfileView({
  name,
  email,
  userId,
}: {
  name: string;
  email: string;
  /** Cognito user ID (shown as before). */
  userId: string;
}) {
  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="account-title" className="ui-card">
        <div className="flex items-center gap-4 border-b border-[var(--ui-border)] px-5 py-5 sm:px-6">
          <Avatar name={name} fallback={email} size="lg" />
          <div className="min-w-0">
            <h2
              id="account-title"
              className="text-lg font-semibold break-words text-[var(--ui-text)]"
            >
              {name || "No name yet"}
            </h2>
            <p className="text-sm break-all text-[var(--ui-text-muted)]">{email}</p>
          </div>
        </div>
        <dl className="flex flex-col gap-4 px-5 py-5 text-sm sm:px-6">
          <div className="grid gap-1 sm:grid-cols-[9rem_1fr] sm:gap-6">
            <dt className="font-medium text-[var(--ui-text-subtle)]">Email</dt>
            <dd className="break-all text-[var(--ui-text)]">{email}</dd>
          </div>
          <div className="grid gap-1 sm:grid-cols-[9rem_1fr] sm:gap-6">
            <dt className="font-medium text-[var(--ui-text-subtle)]">User ID</dt>
            <dd className="font-mono text-xs break-all text-[var(--ui-text-muted)] sm:pt-0.5">
              {userId}
            </dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="details-title" className="ui-card">
        <div className="border-b border-[var(--ui-border)] px-5 py-4 sm:px-6">
          <h2 id="details-title" className="text-base font-semibold text-[var(--ui-text)]">
            Personal details
          </h2>
          <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
            Your full name, as shown across the app.
          </p>
        </div>
        <ProfileForm name={name} />
      </section>

      <section aria-labelledby="password-title" className="ui-card px-5 py-5 sm:px-6">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-4.5"
            >
              <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
              <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
            </svg>
          </span>
          <div>
            <h2 id="password-title" className="text-base font-semibold text-[var(--ui-text)]">
              Password
            </h2>
            <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
              To change your password, sign out and use &quot;Forgot password&quot; on the sign-in
              page.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
