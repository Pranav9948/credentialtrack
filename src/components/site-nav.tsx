"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

/**
 * Links and actions of the shared header (client part: active link + mobile menu).
 * Which links appear is still decided on the server in SiteHeader: signed-in users get the
 * app links and Sign out, signed-out visitors get only Sign in.
 */
const APP_LINKS = [
  { href: "/dashboard", label: "Dashboard" },
  // Organization portal pages live under /org/<slug>, so they highlight "Organizations" too.
  { href: "/orgs", label: "Organizations", alsoActive: "/org/" },
  { href: "/profile", label: "Profile" },
] as const;

function isActive(pathname: string, link: (typeof APP_LINKS)[number]) {
  if (pathname === link.href || pathname.startsWith(`${link.href}/`)) return true;
  return "alsoActive" in link && pathname.startsWith(link.alsoActive);
}

export function SiteNav({ signedIn }: { signedIn: boolean }) {
  const pathname = usePathname() ?? "";
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const desktop = window.matchMedia("(min-width: 48rem)");
    const onResize = () => desktop.matches && setOpen(false);
    window.addEventListener("keydown", onKey);
    desktop.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      desktop.removeEventListener("change", onResize);
    };
  }, [open]);

  if (!signedIn) {
    return (
      <a href="/auth/login" className="ui-btn ui-btn-primary min-h-10 px-4 text-sm">
        Sign in
      </a>
    );
  }

  return (
    <>
      {/* Desktop / tablet */}
      <nav aria-label="Main" className="hidden md:block">
        <ul className="flex items-center gap-1">
          {APP_LINKS.map((link) => {
            const active = isActive(pathname, link);
            return (
              <li key={link.href}>
                <Link
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  className={`relative inline-flex min-h-10 items-center rounded-control px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-focus)] ${
                    active
                      ? "bg-brand-50 text-brand-800 dark:bg-brand-950 dark:text-brand-200"
                      : "text-[var(--ui-text-muted)] hover:bg-[var(--ui-surface-muted)] hover:text-[var(--ui-text)]"
                  }`}
                >
                  {link.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="hidden items-center md:flex">
        <span aria-hidden="true" className="mx-2 h-6 w-px bg-[var(--ui-border)]" />
        <SignOutForm className="ui-btn ui-btn-ghost min-h-10 px-3 text-sm font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text)]" />
      </div>

      {/* Mobile */}
      <div className="md:hidden">
        <button
          ref={buttonRef}
          type="button"
          className="ui-btn ui-btn-ghost size-11 px-0"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={open ? "Close menu" : "Open menu"}
          onClick={() => setOpen((v) => !v)}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.75}
            strokeLinecap="round"
            aria-hidden="true"
            className="size-6"
          >
            <path d={open ? "M6 6l12 12M18 6 6 18" : "M4 7h16M4 12h16M4 17h16"} />
          </svg>
        </button>

        <div
          id={panelId}
          hidden={!open}
          className="absolute inset-x-0 top-full border-b border-[var(--ui-border)] bg-[var(--ui-surface)] shadow-elevated"
        >
          <nav aria-label="Mobile" className="mx-auto max-w-6xl px-4 pt-3 pb-5 sm:px-6">
            <ul className="flex flex-col gap-1">
              {APP_LINKS.map((link) => {
                const active = isActive(pathname, link);
                return (
                  <li key={link.href}>
                    <Link
                      href={link.href}
                      aria-current={active ? "page" : undefined}
                      onClick={() => setOpen(false)}
                      className={`flex min-h-12 items-center rounded-control px-3 text-base font-medium transition-colors ${
                        active
                          ? "bg-brand-50 text-brand-800 dark:bg-brand-950 dark:text-brand-200"
                          : "text-[var(--ui-text)] hover:bg-[var(--ui-surface-muted)]"
                      }`}
                    >
                      {link.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
            <div className="mt-3 border-t border-[var(--ui-border)] pt-3">
              <SignOutForm className="flex min-h-12 w-full items-center rounded-control px-3 text-left text-base font-medium text-[var(--ui-text-muted)] transition-colors hover:bg-[var(--ui-surface-muted)] hover:text-[var(--ui-text)]" />
            </div>
          </nav>
        </div>
      </div>
    </>
  );
}

/** Sign out stays a plain POST form to /auth/logout, exactly as before. */
function SignOutForm({ className }: { className: string }) {
  return (
    <form action="/auth/logout" method="post">
      <button type="submit" className={className}>
        Sign out
      </button>
    </form>
  );
}
