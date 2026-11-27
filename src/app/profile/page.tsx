import { Suspense } from "react";
import { requireSession } from "@/server/auth/current-user";
import { ProfileForm } from "./profile-form";

export const metadata = { title: "Profile" };

export default function ProfilePage() {
  return (
    <main className="mx-auto w-full max-w-xl flex-1 px-6 py-10">
      <h1 className="mb-6 text-2xl font-semibold">Your profile</h1>
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <ProfileContent />
      </Suspense>
    </main>
  );
}

async function ProfileContent() {
  const { user } = await requireSession("/profile");

  return (
    <div className="flex flex-col gap-8">
      <dl className="grid grid-cols-[8rem_1fr] gap-y-2 text-sm">
        <dt className="text-zinc-500">Email</dt>
        <dd>{user.email}</dd>
        <dt className="text-zinc-500">User ID</dt>
        <dd className="font-mono text-xs break-all">{user.sub}</dd>
      </dl>
      <ProfileForm name={user.name} />
      <p className="text-sm text-zinc-500">
        To change your password, sign out and use &quot;Forgot password&quot; on the sign-in page.
      </p>
    </div>
  );
}
