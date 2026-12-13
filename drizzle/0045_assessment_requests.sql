CREATE TYPE "public"."assessment_request_status" AS ENUM('requested', 'questions_sent', 'submitted', 'passed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."notification_kind" AS ENUM('assessment_requested', 'assessment_questions_sent', 'assessment_submitted', 'assessment_marked');--> statement-breakpoint
CREATE TABLE "assessment_request_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"question" text NOT NULL,
	"marks" integer NOT NULL,
	"answer" text,
	"awarded_marks" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_request_questions_position_range" CHECK ("assessment_request_questions"."position" BETWEEN 1 AND 50),
	CONSTRAINT "assessment_request_questions_question_valid" CHECK (char_length(btrim("assessment_request_questions"."question")) BETWEEN 1 AND 2000),
	CONSTRAINT "assessment_request_questions_marks_range" CHECK ("assessment_request_questions"."marks" BETWEEN 1 AND 1000),
	CONSTRAINT "assessment_request_questions_answer_length" CHECK ("assessment_request_questions"."answer" IS NULL OR char_length("assessment_request_questions"."answer") <= 5000),
	CONSTRAINT "assessment_request_questions_awarded_range" CHECK ("assessment_request_questions"."awarded_marks" IS NULL OR "assessment_request_questions"."awarded_marks" BETWEEN 0 AND "assessment_request_questions"."marks")
);
--> statement-breakpoint
CREATE TABLE "assessment_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"learner_user_id" uuid NOT NULL,
	"program_id" uuid NOT NULL,
	"status" "assessment_request_status" DEFAULT 'requested' NOT NULL,
	"total_marks" integer,
	"pass_marks" integer,
	"awarded_marks" integer,
	"feedback" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"questions_sent_at" timestamp with time zone,
	"questions_sent_by_user_id" uuid,
	"submitted_at" timestamp with time zone,
	"marked_at" timestamp with time zone,
	"marked_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_requests_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "assessment_requests_marks_valid" CHECK (("assessment_requests"."total_marks" IS NULL OR "assessment_requests"."total_marks" BETWEEN 1 AND 50000)
       AND ("assessment_requests"."pass_marks" IS NULL OR "assessment_requests"."pass_marks" BETWEEN 1 AND "assessment_requests"."total_marks")
       AND ("assessment_requests"."awarded_marks" IS NULL OR "assessment_requests"."awarded_marks" BETWEEN 0 AND "assessment_requests"."total_marks")),
	CONSTRAINT "assessment_requests_lifecycle" CHECK (("assessment_requests"."status" = 'requested' AND "assessment_requests"."total_marks" IS NULL AND "assessment_requests"."pass_marks" IS NULL
            AND "assessment_requests"."questions_sent_at" IS NULL AND "assessment_requests"."submitted_at" IS NULL
            AND "assessment_requests"."marked_at" IS NULL AND "assessment_requests"."awarded_marks" IS NULL)
       OR ("assessment_requests"."status" = 'questions_sent' AND "assessment_requests"."total_marks" IS NOT NULL
            AND "assessment_requests"."pass_marks" IS NOT NULL AND "assessment_requests"."questions_sent_at" IS NOT NULL
            AND "assessment_requests"."submitted_at" IS NULL AND "assessment_requests"."marked_at" IS NULL AND "assessment_requests"."awarded_marks" IS NULL)
       OR ("assessment_requests"."status" = 'submitted' AND "assessment_requests"."total_marks" IS NOT NULL
            AND "assessment_requests"."pass_marks" IS NOT NULL AND "assessment_requests"."questions_sent_at" IS NOT NULL
            AND "assessment_requests"."submitted_at" IS NOT NULL AND "assessment_requests"."marked_at" IS NULL
            AND "assessment_requests"."awarded_marks" IS NULL)
       OR ("assessment_requests"."status" IN ('passed', 'failed') AND "assessment_requests"."total_marks" IS NOT NULL
            AND "assessment_requests"."pass_marks" IS NOT NULL AND "assessment_requests"."questions_sent_at" IS NOT NULL
            AND "assessment_requests"."submitted_at" IS NOT NULL AND "assessment_requests"."marked_at" IS NOT NULL
            AND "assessment_requests"."awarded_marks" IS NOT NULL
            AND ("assessment_requests"."status" = 'passed') = ("assessment_requests"."awarded_marks" >= "assessment_requests"."pass_marks"))),
	CONSTRAINT "assessment_requests_feedback_length" CHECK ("assessment_requests"."feedback" IS NULL OR char_length("assessment_requests"."feedback") BETWEEN 1 AND 2000),
	CONSTRAINT "assessment_requests_no_self" CHECK ("assessment_requests"."questions_sent_by_user_id" IS DISTINCT FROM "assessment_requests"."learner_user_id"
       AND "assessment_requests"."marked_by_user_id" IS DISTINCT FROM "assessment_requests"."learner_user_id")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" "notification_kind" NOT NULL,
	"title" text NOT NULL,
	"assessment_request_id" uuid,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_title_length" CHECK (char_length("notifications"."title") BETWEEN 1 AND 300)
);
--> statement-breakpoint
ALTER TABLE "credential_requirements" DROP CONSTRAINT "credential_requirements_shape";--> statement-breakpoint
ALTER TABLE "assessment_request_questions" ADD CONSTRAINT "assessment_request_questions_request_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "public"."assessment_requests"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_requests" ADD CONSTRAINT "assessment_requests_questions_sent_by_user_id_users_id_fk" FOREIGN KEY ("questions_sent_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_requests" ADD CONSTRAINT "assessment_requests_marked_by_user_id_users_id_fk" FOREIGN KEY ("marked_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_requests" ADD CONSTRAINT "assessment_requests_enrollment_fk" FOREIGN KEY ("organization_id","enrollment_id","learner_user_id") REFERENCES "public"."enrollments"("organization_id","id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_requests" ADD CONSTRAINT "assessment_requests_program_fk" FOREIGN KEY ("organization_id","program_id") REFERENCES "public"."programs"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "public"."memberships"("organization_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_request_fk" FOREIGN KEY ("organization_id","assessment_request_id") REFERENCES "public"."assessment_requests"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_request_questions_position_key" ON "assessment_request_questions" USING btree ("organization_id","request_id","position");--> statement-breakpoint
CREATE INDEX "assessment_requests_enrollment_idx" ON "assessment_requests" USING btree ("organization_id","enrollment_id","learner_user_id");--> statement-breakpoint
CREATE INDEX "assessment_requests_program_idx" ON "assessment_requests" USING btree ("organization_id","program_id","requested_at");--> statement-breakpoint
CREATE INDEX "assessment_requests_status_idx" ON "assessment_requests" USING btree ("organization_id","status","requested_at");--> statement-breakpoint
CREATE INDEX "assessment_requests_sent_by_idx" ON "assessment_requests" USING btree ("questions_sent_by_user_id");--> statement-breakpoint
CREATE INDEX "assessment_requests_marked_by_idx" ON "assessment_requests" USING btree ("marked_by_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_requests_open_key" ON "assessment_requests" USING btree ("organization_id","enrollment_id") WHERE "assessment_requests"."status" IN ('requested', 'questions_sent', 'submitted');--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_requests_passed_key" ON "assessment_requests" USING btree ("organization_id","enrollment_id") WHERE "assessment_requests"."status" = 'passed';--> statement-breakpoint
CREATE INDEX "notifications_user_idx" ON "notifications" USING btree ("organization_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "notifications_request_idx" ON "notifications" USING btree ("organization_id","assessment_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credential_requirements_trainer_assessment_key" ON "credential_requirements" USING btree ("organization_id","program_id") WHERE "credential_requirements"."kind" = 'pass_assessment' AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."status" = 'active';--> statement-breakpoint
-- Stage 13 (user decision 2026-12-13): a programme is "every required course + the trainer's
-- assessment". Old assessment requirements and minimum-duration requirements are archived (kept as
-- history, with an audit event) before the rule below forbids them as active requirements.
SET ROLE credentialtrack_rls;
WITH archived AS (
  UPDATE public.credential_requirements r
     SET status = 'archived'
   WHERE r.status = 'active'
     AND r.kind::text IN ('pass_assessment', 'minimum_programme_duration')
  RETURNING r.id, r.organization_id, r.program_id, r.kind::text AS kind
)
INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                 details)
SELECT a.organization_id, NULL, 'requirement.removed', 'credential_requirement', a.id,
       jsonb_build_object('programId', a.program_id, 'kind', a.kind,
                          'reason', 'trainer-assessments-replace-old-rules')
  FROM archived a;
RESET ROLE;
--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_simple" CHECK ("credential_requirements"."status" = 'archived' OR "credential_requirements"."kind"::text IN ('course', 'module')
        OR ("credential_requirements"."kind"::text = 'pass_assessment' AND "credential_requirements"."assessment_id" IS NULL));--> statement-breakpoint
ALTER TABLE "credential_requirements" ADD CONSTRAINT "credential_requirements_shape" CHECK (("credential_requirements"."kind"::text = 'min_hours' AND "credential_requirements"."min_minutes" BETWEEN 1 AND 600000 AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."min_days" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'course' AND "credential_requirements"."course_id" IS NOT NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."min_minutes" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."min_days" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'module' AND "credential_requirements"."course_id" IS NOT NULL AND "credential_requirements"."module_id" IS NOT NULL AND "credential_requirements"."min_minutes" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."min_days" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'pass_assessment' AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."min_minutes" IS NULL AND "credential_requirements"."min_days" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'minimum_programme_duration' AND "credential_requirements"."min_days" IS NOT NULL AND "credential_requirements"."min_days" BETWEEN 1 AND 3650 AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."min_minutes" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."hour_category" IS NULL)
        OR ("credential_requirements"."kind"::text = 'category_hours' AND "credential_requirements"."hour_category" IS NOT NULL AND "credential_requirements"."min_minutes" IS NOT NULL AND "credential_requirements"."min_minutes" BETWEEN 1 AND 600000 AND "credential_requirements"."course_id" IS NULL AND "credential_requirements"."module_id" IS NULL AND "credential_requirements"."assessment_id" IS NULL AND "credential_requirements"."min_days" IS NULL));