import { env } from "@/lib/env";

export default function HomePage() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <h1 className="text-3xl font-semibold tracking-tight">{env.NEXT_PUBLIC_APP_NAME}</h1>
      <p className="max-w-md text-zinc-600 dark:text-zinc-400">
        Training, assessment and certification management for training providers.
      </p>
      <p className="text-sm text-zinc-500">Project initialized. Features coming soon</p>
    </main>
  );
}
