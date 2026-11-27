import { Suspense } from "react";
import { requireSession } from "@/server/auth/current-user";

export const metadata = { title: "Dashboard" };

export default function DashboardPage() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <DashboardContent />
      </Suspense>
    </main>
  );
}

async function DashboardContent() {
  const { user } = await requireSession("/dashboard");

  return (
    <div className="flex flex-col gap-2">
      <h1 className="text-2xl font-semibold">Welcome, {user.name || user.email}</h1>
      <p className="text-zinc-600 dark:text-zinc-400">{user.email}</p>
      <p className="mt-6 text-sm text-zinc-500">
        Training programs, cohorts and hours will appear here in later stages.
      </p>
    </div>
  );
}
