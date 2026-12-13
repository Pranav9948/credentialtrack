import Link from "next/link";
import { getCurrentUser } from "@/server/auth/current-user";
import { AUTH_LINKS } from "./brand";
import { ArrowRightIcon } from "./icons";

/**
 * Sign-in-aware buttons for the home page. Same behaviour as the previous home page:
 * signed in -> "Go to dashboard"; signed out -> sign in / create account through the existing
 * /auth/login route handler (plain <a>, because it redirects to Cognito Managed Login).
 * Render inside <Suspense>: reading the session is request-time data.
 */
export async function AuthActions({ variant }: { variant: "header" | "hero" | "cta" | "menu" }) {
  const user = await getCurrentUser();
  return <AuthButtons signedIn={Boolean(user)} variant={variant} />;
}

/** Invisible placeholder with the same size, so the layout does not jump while loading. */
export function AuthActionsPlaceholder({
  variant,
}: {
  variant: "header" | "hero" | "cta" | "menu";
}) {
  return (
    <div aria-hidden="true" className="invisible">
      <AuthButtons signedIn={false} variant={variant} />
    </div>
  );
}

function AuthButtons({
  signedIn,
  variant,
}: {
  signedIn: boolean;
  variant: "header" | "hero" | "cta" | "menu";
}) {
  const inverse = variant === "cta";
  const primary = inverse ? "ui-btn ui-btn-inverse" : "ui-btn ui-btn-primary";
  const secondary = inverse ? "ui-btn ui-btn-outline-inverse" : "ui-btn ui-btn-secondary";
  const layout =
    variant === "header"
      ? "flex items-center gap-2"
      : variant === "menu"
        ? "flex flex-col gap-3"
        : "flex flex-col gap-3 min-[420px]:flex-row min-[420px]:flex-wrap";

  if (signedIn) {
    return (
      <div className={layout}>
        <Link href={AUTH_LINKS.dashboard} className={primary}>
          Go to dashboard
          <ArrowRightIcon className="size-4" />
        </Link>
      </div>
    );
  }

  if (variant === "header") {
    return (
      <div className={layout}>
        <a href={AUTH_LINKS.signIn} className="ui-btn ui-btn-ghost">
          Sign in
        </a>
        <a href={AUTH_LINKS.signUp} className={primary}>
          Get started
        </a>
      </div>
    );
  }

  return (
    <div className={layout}>
      <a href={AUTH_LINKS.signUp} className={primary}>
        Get started
        <ArrowRightIcon className="size-4" />
      </a>
      <a href={AUTH_LINKS.signIn} className={secondary}>
        Sign in
      </a>
    </div>
  );
}
