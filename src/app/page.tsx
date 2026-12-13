import type { Metadata } from "next";
import { BRAND } from "./_landing/brand";
import { LandingHeader } from "./_landing/landing-header";
import {
  Capabilities,
  FinalCta,
  Hero,
  HowItWorks,
  LandingFooter,
  Roles,
  Security,
} from "./_landing/sections";

export const metadata: Metadata = {
  title: { absolute: `${BRAND.name} — ${BRAND.tagline}` },
  description: BRAND.description,
  openGraph: {
    title: `${BRAND.name} — ${BRAND.tagline}`,
    description: BRAND.description,
    siteName: BRAND.name,
    type: "website",
  },
};

/**
 * Public home page. It has its own header and footer; the shared SiteHeader from the root
 * layout is hidden here by the `[data-landing]` rule in globals.css (signed-in pages keep it).
 */
export default function HomePage() {
  return (
    <div data-landing className="flex flex-1 flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-control focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:shadow-elevated"
      >
        Skip to content
      </a>
      <LandingHeader />
      <main id="main" className="flex-1">
        <Hero />
        <Capabilities />
        <HowItWorks />
        <Roles />
        <Security />
        <FinalCta />
      </main>
      <LandingFooter />
    </div>
  );
}
