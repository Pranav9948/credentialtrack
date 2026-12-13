import { Suspense } from "react";
import { PageHeader, PageSkeleton } from "@/components/page-header";
import { requireSession } from "@/server/auth/current-user";
import { ProfileView } from "./profile-view";

export const metadata = { title: "Profile" };

export default function ProfilePage() {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex flex-col gap-8">
        <PageHeader
          eyebrow="Account"
          title="Your profile"
          description="Your personal details and sign-in information."
        />
        <Suspense fallback={<PageSkeleton blocks={["h-40", "h-52", "h-24"]} />}>
          <ProfileContent />
        </Suspense>
      </div>
    </main>
  );
}

async function ProfileContent() {
  const { user } = await requireSession("/profile");

  return <ProfileView name={user.name} email={user.email} userId={user.sub} />;
}
