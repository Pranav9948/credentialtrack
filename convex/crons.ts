import { cronJobs } from "convex/server";
import { purgeExpiredTokensRef } from "./lib/functions";

const crons = cronJobs();

// Expired viewer tokens are removed every minute (Stage 8.8).
crons.interval("purge expired viewer tokens", { minutes: 1 }, purgeExpiredTokensRef);

export default crons;
