import Link from "next/link";
import { Suspense } from "react";
import { AuthActions, AuthActionsPlaceholder } from "./auth-actions";
import { BRAND, SECTIONS } from "./brand";
import { LogoMark } from "./icons";
import { MobileMenu } from "./mobile-menu";

export function BrandLink({ className = "" }: { className?: string }) {
  return (
    <Link
      href="/"
      className={`inline-flex items-center gap-2.5 rounded-control text-[var(--ui-text)] ${className}`}
    >
      <LogoMark className="size-8 text-brand-700" />
      <span className="text-lg font-semibold tracking-tight">{BRAND.name}</span>
    </Link>
  );
}

/** Header of the public home page (the signed-in pages keep the shared SiteHeader). */
export function LandingHeader() {
  return (
    <header className="sticky top-0 z-40 border-b border-[var(--ui-border)]/80 bg-white/90 backdrop-blur supports-[backdrop-filter]:bg-white/75">
      <div className="relative mx-auto flex h-16 max-w-landing items-center justify-between gap-6 px-5 sm:px-8">
        <BrandLink />

        <nav aria-label="Main" className="hidden lg:block">
          <ul className="flex items-center gap-1">
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  className="rounded-control px-3 py-2 text-sm font-medium text-[var(--ui-text-muted)] transition-colors hover:bg-[var(--ui-surface-muted)] hover:text-[var(--ui-text)]"
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="hidden lg:block">
          <Suspense fallback={<AuthActionsPlaceholder variant="header" />}>
            <AuthActions variant="header" />
          </Suspense>
        </div>

        <MobileMenu
          actions={
            <Suspense fallback={<AuthActionsPlaceholder variant="menu" />}>
              <AuthActions variant="menu" />
            </Suspense>
          }
        />
      </div>
    </header>
  );
}
