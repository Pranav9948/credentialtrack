"use client";

import { useEffect, useId, useRef, useState } from "react";
import { SECTIONS } from "./brand";
import { CloseIcon, MenuIcon } from "./icons";

/**
 * Mobile navigation (below the lg breakpoint). Opens a panel under the header with the
 * in-page links and the sign-in actions (passed in as a server-rendered slot).
 * Closes on link click, Escape, or when the screen becomes wide enough for the desktop nav.
 */
export function MobileMenu({ actions }: { actions: React.ReactNode }) {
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
    const desktop = window.matchMedia("(min-width: 64rem)");
    const onResize = () => desktop.matches && setOpen(false);
    window.addEventListener("keydown", onKey);
    desktop.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      desktop.removeEventListener("change", onResize);
    };
  }, [open]);

  return (
    <div className="lg:hidden">
      <button
        ref={buttonRef}
        type="button"
        className="ui-btn ui-btn-ghost size-11 px-0"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={open ? "Close menu" : "Open menu"}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <CloseIcon className="size-6" /> : <MenuIcon className="size-6" />}
      </button>

      <div
        id={panelId}
        hidden={!open}
        className="absolute inset-x-0 top-full border-b border-[var(--ui-border)] bg-white shadow-elevated"
      >
        <nav aria-label="Mobile" className="mx-auto max-w-landing px-5 pt-3 pb-6 sm:px-8">
          <ul className="flex flex-col">
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  onClick={() => setOpen(false)}
                  className="flex min-h-12 items-center rounded-control px-3 text-base font-medium text-[var(--ui-text)] transition-colors hover:bg-[var(--ui-surface-muted)]"
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
          <div className="mt-4 border-t border-[var(--ui-border)] pt-5">{actions}</div>
        </nav>
      </div>
    </div>
  );
}
