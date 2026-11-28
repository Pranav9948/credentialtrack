import Link from "next/link";
import { Suspense } from "react";
import { requireUserSession } from "@/server/auth/current-user";
import { CreateOrgForm } from "./create-org-form";

export const metadata = { title: "Create organization" };

export default function NewOrganizationPage() {
  return (
    <main className="mx-auto w-full max-w-xl flex-1 px-6 py-10">
      <Link href="/orgs" className="text-sm text-zinc-500 hover:underline">
        ← Organizations
      </Link>
      <h1 className="mt-2 mb-2 text-2xl font-semibold">Create an organization</h1>
      <p className="mb-6 text-sm text-zinc-600 dark:text-zinc-400">
        For example, a training provider. You will be its owner and can invite your team later.
      </p>
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <Gate />
      </Suspense>
    </main>
  );
}

async function Gate() {
  await requireUserSession("/orgs/new");
  return <CreateOrgForm />;
}
