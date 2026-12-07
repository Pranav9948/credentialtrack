import { z } from "zod";
import { apiRoute, withMeta } from "@/server/api/handler";
import {
  getLearnerReport,
  learnerQuerySchema,
  reportErrorFor,
  reportPageMeta,
} from "@/server/training/reports";

/**
 * GET /api/v1/orgs/{slug}/reports/learners   (reports:view - owner, admin, coordinator)
 *
 * Report C (Stage 12.4): one page of learner progress - the SAME loader as the Learner progress
 * tab (app.report_learners). Eligibility is decided by the database.
 *
 *   program, cohort      ids (optional)
 *   learner              name or email contains (1-100 characters)
 *   enrollmentStatus     all (default) | active | completed | withdrawn
 *   assessmentStatus     all (default) | none_required | passed_all | in_progress
 *   eligibility          all (default) | eligible | requirements_not_met | withdrawn | no_requirements
 *   certificateStatus    all (default) | none | valid | expired | revoked
 *   sort                 learner_asc (default) | program_asc | enrolled_desc | eligibility_asc
 *   page, pageSize       as for every report (pageSize 1..100, default 25)
 *
 * Response: `{ data: LearnerReportItem[], meta: { page, pageSize, total, totalPages, hasNext,
 * hasPrevious } }`. Former members have no name or email. Never notes or reasons.
 */
const params = z.object({ slug: z.string().min(1).max(100) });

export const GET = apiRoute(
  {
    route: "/api/v1/orgs/[slug]/reports/learners",
    params,
    query: learnerQuerySchema,
    org: { slug: ({ params }) => params.slug, permission: "reports:view", required: true },
    mapError: reportErrorFor,
  },
  async ({ user, org, query }) => {
    const page = await getLearnerReport({ user, org, role: org.role }, query);
    return withMeta(page.items, reportPageMeta(page));
  },
);
