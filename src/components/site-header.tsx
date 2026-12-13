import Link from "next/link";
import { LogoMark } from "@/app/_landing/icons";
import { env } from "@/lib/env";
import { getCurrentUser } from "@/server/auth/current-user";
import { SiteNav } from "./site-nav";

/**
 * Top bar. Shows Dashboard/Organizations/Profile/Sign out when signed in, Sign in otherwise.
 * The signed-in check stays here on the server; SiteNav only adds the active link and the
 * mobile menu. Sign out is a POST form (works without JavaScript and cannot be triggered by a
 * simple link); Sign in is a plain <a> because /auth/login is a route handler that redirects
 * to Cognito.
 */
export async function SiteHeader() {
  const user = await getCurrentUser();

  return (
    <HeaderShell>
      <SiteNav signedIn={Boolean(user)} />
    </HeaderShell>
  );
}

/** Same bar without user-specific links, shown while the session is being read. */
export function HeaderShell({ children }: { children?: React.ReactNode }) {
  return (
    // data-site-header: lets the public home page hide this bar (it has its own header).
    <header
      data-site-header
      className="sticky top-0 z-40 border-b border-[var(--ui-border)] bg-background/85 backdrop-blur supports-[backdrop-filter]:bg-background/75"
    >
      <div className="relative mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
        <Link
          href="/"
          className="inline-flex min-w-0 items-center gap-2.5 rounded-control text-[var(--ui-text)] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--ui-focus)]"
        >
          <LogoMark className="size-8 shrink-0 text-brand-700 dark:text-brand-500" />
          <span className="truncate text-lg font-semibold tracking-tight">
            {env.NEXT_PUBLIC_APP_NAME}
          </span>
        </Link>
        <div className="flex items-center gap-1">{children}</div>
      </div>
    </header>
  );
}
