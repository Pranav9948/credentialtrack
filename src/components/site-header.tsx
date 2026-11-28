import Link from "next/link";
import { env } from "@/lib/env";
import { getCurrentUser } from "@/server/auth/current-user";

/** Top bar. Shows Dashboard/Profile/Sign out when signed in, Sign in otherwise. */
export async function SiteHeader() {
  const user = await getCurrentUser();

  return (
    <HeaderShell>
      {user ? (
        <>
          <Link href="/dashboard" className="hover:underline">
            Dashboard
          </Link>
          <Link href="/orgs" className="hover:underline">
            Organizations
          </Link>
          <Link href="/profile" className="hover:underline">
            Profile
          </Link>
          {/* POST form: works without JavaScript and cannot be triggered by a simple link. */}
          <form action="/auth/logout" method="post">
            <button type="submit" className="hover:underline">
              Sign out
            </button>
          </form>
        </>
      ) : (
        // Plain <a>: /auth/login is a route handler that redirects to Cognito.
        <a href="/auth/login" className="hover:underline">
          Sign in
        </a>
      )}
    </HeaderShell>
  );
}

/** Same bar without user-specific links, shown while the session is being read. */
export function HeaderShell({ children }: { children?: React.ReactNode }) {
  return (
    <header className="border-b border-zinc-200 dark:border-zinc-800">
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-6">
        <Link href="/" className="font-semibold">
          {env.NEXT_PUBLIC_APP_NAME}
        </Link>
        <nav className="flex items-center gap-5 text-sm">{children}</nav>
      </div>
    </header>
  );
}
