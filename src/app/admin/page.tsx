import { Suspense } from "react";
import { listAllOrganizations } from "@/server/admin/organizations";
import { requirePlatformAdmin } from "@/server/authz/platform-admin";
import { AdminSkeleton, AdminView } from "./admin-view";

export const metadata = { title: "Platform admin" };

export default function AdminPage() {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<AdminSkeleton />}>
        <Admin />
      </Suspense>
    </main>
  );
}

async function Admin() {
  // Security boundary: database flag users.is_platform_admin. Non-admins get a 404.
  const admin = await requirePlatformAdmin("/admin");
  const orgs = await listAllOrganizations(admin);
  return <AdminView orgs={orgs} />;
}
