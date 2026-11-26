import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  // Docker on Windows does not forward file-change events into the container,
  // so docker-compose.yml sets WATCH_POLLING=true to check files for changes every second.
  ...(process.env.WATCH_POLLING === "true" && { watchOptions: { pollIntervalMs: 1000 } }),
  cacheComponents: true,
  partialPrefetching: true,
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
