/**
 * Public brand of the product, used by the public home page only.
 *
 * Signed-in pages still use NEXT_PUBLIC_APP_NAME (src/lib/env.ts); technical identifiers
 * (package, database, Docker, AWS) intentionally keep the "credentialtrack" name.
 */
export const BRAND = {
  name: "Credenza",
  tagline: "Training. Credentials. Compliance.",
  description:
    "Credenza helps training providers and healthcare organizations manage training programs, learner progress, assessments, evidence and certificates in one connected platform.",
} as const;

/** In-page sections of the home page. Every navigation link points to one of these. */
export const SECTIONS = [
  { id: "product", label: "Product" },
  { id: "how-it-works", label: "How it works" },
  { id: "solutions", label: "Solutions" },
  { id: "security", label: "Security" },
] as const;

/** Existing route handlers that redirect to Cognito Managed Login (use plain <a>). */
export const AUTH_LINKS = {
  signIn: "/auth/login",
  signUp: "/auth/login?screen=signup",
  dashboard: "/dashboard",
} as const;
