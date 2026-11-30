import type { NextConfig } from "next";

const isHttps = (process.env.NEXT_PUBLIC_APP_URL ?? "").startsWith("https://");

/** Security headers sent with every response. */
export const securityHeaders = [
  // Nobody may show our pages inside a frame (clickjacking protection).
  { key: "X-Frame-Options", value: "DENY" },
  {
    key: "Content-Security-Policy",
    // form-action includes Cognito because sign-out redirects there after the form POST.
    value:
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self' https://*.amazoncognito.com",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Never leak full URLs (which may contain one-time codes) to other sites.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  // Force HTTPS for 2 years once the site is served over HTTPS.
  ...(isHttps
    ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]
    : []),
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // Self-contained server bundle for the production Docker image (Dockerfile "runner" stage).
  output: "standalone",
  // Docker on Windows does not forward file-change events into the container,
  // so docker-compose.yml sets WATCH_POLLING=true to check files for changes every second.
  ...(process.env.WATCH_POLLING === "true" && { watchOptions: { pollIntervalMs: 1000 } }),
  cacheComponents: true,
  partialPrefetching: true,
  // Do not let `next dev` write a generic AGENTS.md when an AI coding agent runs it.
  agentRules: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
