import Link from "next/link";
import { Suspense } from "react";
import { env } from "@/lib/env";
import { getCurrentUser } from "@/server/auth/current-user";

export default function HomePage() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-3xl font-semibold tracking-tight">{env.NEXT_PUBLIC_APP_NAME}</h1>
      <p className="max-w-md text-zinc-600 dark:text-zinc-400">
        Training, assessment and certification management for training providers.
      </p>
      <Suspense fallback={<div className="h-10" />}>
        <HomeActions />
      </Suspense>
    </main>
  );
}

const primary =
  "rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300";
const secondary =
  "rounded-md border border-zinc-300 px-4 py-2 text-sm font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900";

async function HomeActions() {
  const user = await getCurrentUser();

  if (user) {
    return (
      <Link href="/dashboard" className={primary}>
        Go to dashboard
      </Link>
    );
  }

  // Plain <a>: these are route handlers that redirect to Cognito Managed Login.
  return (
    <div className="flex gap-3">
      <a href="/auth/login" className={primary}>
        Sign in
      </a>
      <a href="/auth/login?screen=signup" className={secondary}>
        Create account
      </a>
    </div>
  );
}
