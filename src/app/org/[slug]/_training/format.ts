/** Formatting shared by server and client components (no server imports). */

/** "2026-12-02 14:05 UTC" - export times are shown in UTC. */
export const formatDateTime = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
