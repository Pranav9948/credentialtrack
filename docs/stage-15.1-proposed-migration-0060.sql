-- =====================================================================================
-- PROPOSED migration 0060_automation - Stage 15.1 DESIGN ONLY. NOT A MIGRATION FILE.
--
-- This file lives in docs/ on purpose: Drizzle never reads it, nothing runs it. It is the exact
-- SQL proposed for review (docs/stage-15.1-design.md, Section 8). After approval it becomes
-- drizzle/0060_automation.sql in Stage 15.3, together with src/server/db/schema.ts, the
-- journal entry and the snapshot (the Drizzle-generated part at the top must then match
-- `drizzle-kit generate` exactly; small formatting differences are expected there).
--
-- Needs BEFORE it runs (also Stage 15.3, same approval; Stage 15.2 is the local n8n setup and
-- is independent of this file): the login role credentialtrack_automation, created by
-- scripts/db/bootstrap.mts (preflight below refuses otherwise).
--
-- Contents
--   A. Drizzle part: 3 notification kinds, 3 types, 10 tables, constraints, indexes
--   B. Preflight (role checks, read only)
--   C. Privileges, row-level security, policies
--   D. Internal helpers (no grants)
--   E. Outgoing events: emit + triggers on certificates and enrollments
--   F. Automation role functions (credentialtrack_automation only)
--   G. Web functions (credentialtrack_app): webhook endpoints, scheduled reports
--   H. Grants, triggers
--
-- Rules as in 0048-0058: every function SECURITY DEFINER, owned by credentialtrack_rls
-- (NOLOGIN), SET search_path = pg_catalog, pg_temp, every name schema-qualified, no dynamic SQL,
-- REVOKE ALL FROM PUBLIC then EXECUTE for exactly one role. Automation functions never take an
-- organization id from the caller: they work across organizations and return ids/counts only.
-- The three new notification kinds are NOT used as values in this file (PostgreSQL allows that
-- only after the transaction that added them); function bodies are not evaluated here.
-- =====================================================================================

-- ============================================================== A. Drizzle part
ALTER TYPE "public"."notification_kind" ADD VALUE 'training_overdue';--> statement-breakpoint
ALTER TYPE "public"."notification_kind" ADD VALUE 'overdue_summary';--> statement-breakpoint
ALTER TYPE "public"."notification_kind" ADD VALUE 'scheduled_report';--> statement-breakpoint
CREATE TYPE "public"."webhook_delivery_status" AS ENUM('pending', 'sending', 'retrying', 'succeeded', 'failed', 'dead_lettered');--> statement-breakpoint
CREATE TYPE "public"."report_schedule_frequency" AS ENUM('weekly', 'monthly');--> statement-breakpoint
CREATE TYPE "public"."email_delivery_status" AS ENUM('pending', 'sending', 'retrying', 'sent', 'failed', 'dead_lettered', 'unknown');--> statement-breakpoint
CREATE TABLE "webhook_endpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"url" text NOT NULL,
	"event_types" text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"disabled_reason" text,
	"consecutive_failures" smallint DEFAULT 0 NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "webhook_endpoints_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "webhook_endpoints_url_key" UNIQUE("integration_id","url"),
	CONSTRAINT "webhook_endpoints_url_format" CHECK (char_length("webhook_endpoints"."url") BETWEEN 12 AND 500
       AND "webhook_endpoints"."url" ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+(:443)?(/[A-Za-z0-9._~%!$&''()*+,;=:@/-]*)?(\?[A-Za-z0-9._~%!$&''()*+,;=:@/?-]*)?$'
       AND "webhook_endpoints"."url" !~ '^https://([0-9]+\.)+[0-9]+(:443)?([/?]|$)'
       AND "webhook_endpoints"."url" !~ '^https://([^/?]*\.)?(local|localhost|internal|intranet|lan|home|corp|arpa|test|invalid|example)(:443)?([/?]|$)'),
	CONSTRAINT "webhook_endpoints_event_types_valid" CHECK (cardinality("webhook_endpoints"."event_types") BETWEEN 1 AND 9
       AND "webhook_endpoints"."event_types" <@ ARRAY['certificate.issued', 'certificate.revoked', 'certificate.expiring', 'certificate.expired', 'enrollment.created', 'enrollment.completed', 'enrollment.withdrawn', 'training.overdue', 'webhook.ping']::text[]
       AND array_position("webhook_endpoints"."event_types", NULL) IS NULL),
	CONSTRAINT "webhook_endpoints_lifecycle" CHECK (("webhook_endpoints"."status" = 'active' AND "webhook_endpoints"."disabled_at" IS NULL AND "webhook_endpoints"."disabled_reason" IS NULL)
       OR ("webhook_endpoints"."status" = 'disabled' AND "webhook_endpoints"."disabled_at" IS NOT NULL
            AND "webhook_endpoints"."disabled_reason" IN ('by_admin', 'gone', 'too_many_failures'))),
	CONSTRAINT "webhook_endpoints_failures" CHECK ("webhook_endpoints"."consecutive_failures" BETWEEN 0 AND 1000)
);
--> statement-breakpoint
CREATE TABLE "webhook_endpoint_secrets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"version" smallint NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"kms_key_arn" text,
	"encrypted_data_key" "bytea",
	"iv" "bytea",
	"ciphertext" "bytea",
	"auth_tag" "bytea",
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retire_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "webhook_endpoint_secrets_version_key" UNIQUE("endpoint_id","version"),
	CONSTRAINT "webhook_endpoint_secrets_version_range" CHECK ("webhook_endpoint_secrets"."version" BETWEEN 1 AND 32000),
	CONSTRAINT "webhook_endpoint_secrets_lifecycle" CHECK (("webhook_endpoint_secrets"."status" = 'active' AND "webhook_endpoint_secrets"."retire_at" IS NULL AND "webhook_endpoint_secrets"."revoked_at" IS NULL)
       OR ("webhook_endpoint_secrets"."status" = 'retiring' AND "webhook_endpoint_secrets"."retire_at" IS NOT NULL AND "webhook_endpoint_secrets"."revoked_at" IS NULL)
       OR ("webhook_endpoint_secrets"."status" = 'revoked' AND "webhook_endpoint_secrets"."revoked_at" IS NOT NULL)),
	CONSTRAINT "webhook_endpoint_secrets_material" CHECK (("webhook_endpoint_secrets"."status" = 'revoked' AND "webhook_endpoint_secrets"."kms_key_arn" IS NULL AND "webhook_endpoint_secrets"."encrypted_data_key" IS NULL
            AND "webhook_endpoint_secrets"."iv" IS NULL AND "webhook_endpoint_secrets"."ciphertext" IS NULL AND "webhook_endpoint_secrets"."auth_tag" IS NULL)
       OR ("webhook_endpoint_secrets"."status" <> 'revoked'
            AND "webhook_endpoint_secrets"."kms_key_arn" ~ '^arn:aws[a-z-]*:kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]{1,128}$'
            AND octet_length("webhook_endpoint_secrets"."encrypted_data_key") BETWEEN 1 AND 1024
            AND octet_length("webhook_endpoint_secrets"."iv") = 12 AND octet_length("webhook_endpoint_secrets"."auth_tag") = 16
            AND octet_length("webhook_endpoint_secrets"."ciphertext") BETWEEN 1 AND 256))
);
--> statement-breakpoint
CREATE TABLE "outgoing_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"data" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outgoing_events_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "outgoing_events_dedupe_key" UNIQUE("organization_id","dedupe_key"),
	CONSTRAINT "outgoing_events_event_type" CHECK ("outgoing_events"."event_type" IN ('certificate.issued', 'certificate.revoked', 'certificate.expiring', 'certificate.expired', 'enrollment.created', 'enrollment.completed', 'enrollment.withdrawn', 'training.overdue', 'webhook.ping')),
	CONSTRAINT "outgoing_events_dedupe_key_format" CHECK ("outgoing_events"."dedupe_key" ~ '^[a-z][a-z0-9_.:-]{1,150}$'),
	CONSTRAINT "outgoing_events_data" CHECK (jsonb_typeof("outgoing_events"."data") = 'object' AND pg_column_size("outgoing_events"."data") <= 1024)
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"status" "webhook_delivery_status" DEFAULT 'pending' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"max_attempts" smallint DEFAULT 8 NOT NULL,
	"replay_count" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"last_http_status" smallint,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "webhook_deliveries_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "webhook_deliveries_endpoint_event_key" UNIQUE("endpoint_id","event_id"),
	CONSTRAINT "webhook_deliveries_attempts" CHECK ("webhook_deliveries"."max_attempts" BETWEEN 1 AND 10
       AND "webhook_deliveries"."attempts" BETWEEN 0 AND "webhook_deliveries"."max_attempts"
       AND "webhook_deliveries"."replay_count" BETWEEN 0 AND 5),
	CONSTRAINT "webhook_deliveries_http_status" CHECK ("webhook_deliveries"."last_http_status" IS NULL OR "webhook_deliveries"."last_http_status" BETWEEN 100 AND 599),
	CONSTRAINT "webhook_deliveries_error_code" CHECK ("webhook_deliveries"."last_error_code" IS NULL OR "webhook_deliveries"."last_error_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "webhook_deliveries_lifecycle" CHECK (("webhook_deliveries"."status" = 'sending'
            AND "webhook_deliveries"."claim_token" IS NOT NULL AND "webhook_deliveries"."lease_expires_at" IS NOT NULL
            AND "webhook_deliveries"."completed_at" IS NULL AND "webhook_deliveries"."attempts" >= 1)
       OR ("webhook_deliveries"."status" IN ('pending', 'retrying')
            AND "webhook_deliveries"."claim_token" IS NULL AND "webhook_deliveries"."lease_expires_at" IS NULL AND "webhook_deliveries"."completed_at" IS NULL)
       OR ("webhook_deliveries"."status" IN ('succeeded', 'failed', 'dead_lettered')
            AND "webhook_deliveries"."claim_token" IS NULL AND "webhook_deliveries"."lease_expires_at" IS NULL AND "webhook_deliveries"."completed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "webhook_delivery_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"replay_no" smallint DEFAULT 0 NOT NULL,
	"attempt_no" smallint NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"outcome" text,
	"http_status" smallint,
	"error_code" text,
	"duration_ms" integer,
	CONSTRAINT "webhook_delivery_attempts_key" UNIQUE("organization_id","delivery_id","replay_no","attempt_no"),
	CONSTRAINT "webhook_delivery_attempts_attempt_no" CHECK ("webhook_delivery_attempts"."attempt_no" BETWEEN 1 AND 10 AND "webhook_delivery_attempts"."replay_no" BETWEEN 0 AND 5),
	CONSTRAINT "webhook_delivery_attempts_outcome" CHECK (("webhook_delivery_attempts"."outcome" IS NULL AND "webhook_delivery_attempts"."finished_at" IS NULL)
       OR ("webhook_delivery_attempts"."outcome" IN ('succeeded', 'retryable_error', 'permanent_error', 'lease_expired')
            AND "webhook_delivery_attempts"."finished_at" IS NOT NULL)),
	CONSTRAINT "webhook_delivery_attempts_http_status" CHECK ("webhook_delivery_attempts"."http_status" IS NULL OR "webhook_delivery_attempts"."http_status" BETWEEN 100 AND 599),
	CONSTRAINT "webhook_delivery_attempts_error_code" CHECK ("webhook_delivery_attempts"."error_code" IS NULL OR "webhook_delivery_attempts"."error_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "webhook_delivery_attempts_duration" CHECK ("webhook_delivery_attempts"."duration_ms" IS NULL OR "webhook_delivery_attempts"."duration_ms" BETWEEN 0 AND 600000)
);
--> statement-breakpoint
CREATE TABLE "report_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"report_type" "report_export_type" NOT NULL,
	"format" "report_export_format" NOT NULL,
	"parameters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"frequency" "report_schedule_frequency" NOT NULL,
	"run_day" smallint NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"paused_reason" text,
	"next_run_on" date NOT NULL,
	"last_queued_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "report_schedules_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "report_schedules_type" CHECK ("report_schedules"."report_type" IN ('completion', 'cohorts', 'learners', 'certificates')
       AND "report_schedules"."format" IN ('csv', 'pdf')),
	CONSTRAINT "report_schedules_run_day" CHECK (("report_schedules"."frequency" = 'weekly' AND "report_schedules"."run_day" BETWEEN 1 AND 7)
       OR ("report_schedules"."frequency" = 'monthly' AND "report_schedules"."run_day" BETWEEN 1 AND 28)),
	CONSTRAINT "report_schedules_parameters" CHECK (jsonb_typeof("report_schedules"."parameters") = 'object' AND pg_column_size("report_schedules"."parameters") <= 2048),
	CONSTRAINT "report_schedules_lifecycle" CHECK (("report_schedules"."status" = 'active' AND "report_schedules"."paused_reason" IS NULL)
       OR ("report_schedules"."status" = 'paused' AND "report_schedules"."paused_reason" IN ('by_user', 'permission_lost')))
);
--> statement-breakpoint
CREATE TABLE "report_schedule_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"schedule_id" uuid NOT NULL,
	"run_on" date NOT NULL,
	"export_id" uuid,
	"notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "report_schedule_runs_key" UNIQUE("schedule_id","run_on")
);
--> statement-breakpoint
CREATE TABLE "automation_job_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"execution" integer DEFAULT 1 NOT NULL,
	"result" jsonb,
	"error_code" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "automation_job_runs_idempotency_key" UNIQUE("idempotency_key"),
	CONSTRAINT "automation_job_runs_execution" CHECK ("automation_job_runs"."execution" >= 1),
	CONSTRAINT "automation_job_runs_job" CHECK ("automation_job_runs"."job" IN ('certificate_reminders', 'certificate_expiry_flags', 'overdue_training', 'scheduled_reports', 'report_notices', 'webhook_time_events', 'notification_emails', 'retention_cleanup', 'workflow_error')),
	CONSTRAINT "automation_job_runs_key_format" CHECK ("automation_job_runs"."idempotency_key" ~ '^[A-Za-z0-9:._-]{8,100}$'),
	CONSTRAINT "automation_job_runs_error_code" CHECK ("automation_job_runs"."error_code" IS NULL OR "automation_job_runs"."error_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "automation_job_runs_result" CHECK ("automation_job_runs"."result" IS NULL OR (jsonb_typeof("automation_job_runs"."result") = 'object' AND pg_column_size("automation_job_runs"."result") <= 1024)),
	CONSTRAINT "automation_job_runs_lifecycle" CHECK (("automation_job_runs"."status" = 'running' AND "automation_job_runs"."finished_at" IS NULL)
       OR ("automation_job_runs"."status" IN ('succeeded', 'failed') AND "automation_job_runs"."finished_at" IS NOT NULL))
);
--> statement-breakpoint
-- One e-mail per in-app notification at most (decision E2). Never stores the address, subject or
-- text: the address is read at send time, the text is a fixed template with a link.
-- Status 'unknown' (final): the provider MAY have accepted the e-mail but we never learned the
-- result (lease ran out during a send, or the adapter could not tell). It is never resent
-- automatically and never counted as failed; the row keeps what an investigation needs
-- (attempts, when the last send started, which attempt, the reason code, the notification kind).
CREATE TABLE "email_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"notification_id" uuid NOT NULL,
	"notification_kind" text NOT NULL,
	"template" text DEFAULT 'notification_v1' NOT NULL,
	"status" "email_delivery_status" DEFAULT 'pending' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"max_attempts" smallint DEFAULT 5 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"provider_message_id" text,
	"last_error_code" text,
	"last_attempt_started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "email_deliveries_organization_id_id_key" UNIQUE("organization_id","id"),
	CONSTRAINT "email_deliveries_notification_key" UNIQUE("notification_id"),
	CONSTRAINT "email_deliveries_kind" CHECK ("email_deliveries"."notification_kind" IN ('certificate_expiry', 'cohort_ending', 'training_overdue', 'overdue_summary')),
	CONSTRAINT "email_deliveries_template" CHECK ("email_deliveries"."template" IN ('notification_v1')),
	CONSTRAINT "email_deliveries_attempts" CHECK ("email_deliveries"."max_attempts" BETWEEN 1 AND 10
       AND "email_deliveries"."attempts" BETWEEN 0 AND "email_deliveries"."max_attempts"),
	CONSTRAINT "email_deliveries_provider_message_id" CHECK ("email_deliveries"."provider_message_id" IS NULL OR "email_deliveries"."provider_message_id" ~ '^[A-Za-z0-9._@<>+=-]{1,200}$'),
	CONSTRAINT "email_deliveries_error_code" CHECK ("email_deliveries"."last_error_code" IS NULL OR "email_deliveries"."last_error_code" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "email_deliveries_lifecycle" CHECK (("email_deliveries"."status" = 'sending'
            AND "email_deliveries"."claim_token" IS NOT NULL AND "email_deliveries"."lease_expires_at" IS NOT NULL
            AND "email_deliveries"."completed_at" IS NULL AND "email_deliveries"."attempts" >= 1)
       OR ("email_deliveries"."status" IN ('pending', 'retrying')
            AND "email_deliveries"."claim_token" IS NULL AND "email_deliveries"."lease_expires_at" IS NULL AND "email_deliveries"."completed_at" IS NULL)
       OR ("email_deliveries"."status" IN ('sent', 'failed', 'dead_lettered', 'unknown')
            AND "email_deliveries"."claim_token" IS NULL AND "email_deliveries"."lease_expires_at" IS NULL AND "email_deliveries"."completed_at" IS NOT NULL)),
	CONSTRAINT "email_deliveries_sent" CHECK (("email_deliveries"."status" = 'sent') = ("email_deliveries"."provider_message_id" IS NOT NULL)),
	CONSTRAINT "email_deliveries_unknown" CHECK ("email_deliveries"."status" <> 'unknown'
       OR ("email_deliveries"."last_attempt_started_at" IS NOT NULL AND "email_deliveries"."attempts" >= 1
           AND "email_deliveries"."last_error_code" IN ('lease_expired', 'result_unknown'))),
	CONSTRAINT "email_deliveries_attempt_started" CHECK ("email_deliveries"."attempts" = 0 OR "email_deliveries"."last_attempt_started_at" IS NOT NULL)
);
--> statement-breakpoint
-- Decision E2 (preferences): reminder e-mails per person and organization. NO ROW = OFF: nobody
-- gets e-mail until they switch it on. In-app notifications never depend on this table.
CREATE TABLE "email_preferences" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"reminder_emails" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_preferences_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "report_export_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_organization_id_id_key" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_organization_id_id_key" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "email_preferences" ADD CONSTRAINT "email_preferences_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "public"."memberships"("organization_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_deliveries" ADD CONSTRAINT "email_deliveries_member_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "public"."memberships"("organization_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_deliveries" ADD CONSTRAINT "email_deliveries_notification_fk" FOREIGN KEY ("organization_id","notification_id") REFERENCES "public"."notifications"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_integration_fk" FOREIGN KEY ("organization_id","integration_id") REFERENCES "public"."integrations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoint_secrets" ADD CONSTRAINT "webhook_endpoint_secrets_endpoint_fk" FOREIGN KEY ("organization_id","endpoint_id") REFERENCES "public"."webhook_endpoints"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoint_secrets" ADD CONSTRAINT "webhook_endpoint_secrets_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outgoing_events" ADD CONSTRAINT "outgoing_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_endpoint_fk" FOREIGN KEY ("organization_id","endpoint_id") REFERENCES "public"."webhook_endpoints"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event_fk" FOREIGN KEY ("organization_id","event_id") REFERENCES "public"."outgoing_events"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_delivery_attempts" ADD CONSTRAINT "webhook_delivery_attempts_delivery_fk" FOREIGN KEY ("organization_id","delivery_id") REFERENCES "public"."webhook_deliveries"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_schedules" ADD CONSTRAINT "report_schedules_owner_member_fk" FOREIGN KEY ("organization_id","owner_user_id") REFERENCES "public"."memberships"("organization_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_schedule_runs" ADD CONSTRAINT "report_schedule_runs_schedule_fk" FOREIGN KEY ("organization_id","schedule_id") REFERENCES "public"."report_schedules"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_schedule_runs" ADD CONSTRAINT "report_schedule_runs_export_fk" FOREIGN KEY ("organization_id","export_id") REFERENCES "public"."report_exports"("organization_id","id") ON DELETE set null ("export_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_report_export_fk" FOREIGN KEY ("organization_id","report_export_id") REFERENCES "public"."report_exports"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webhook_endpoints_org_status_idx" ON "webhook_endpoints" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "webhook_endpoints_integration_idx" ON "webhook_endpoints" USING btree ("organization_id","integration_id");--> statement-breakpoint
CREATE INDEX "webhook_endpoints_created_by_idx" ON "webhook_endpoints" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_endpoint_secrets_one_active" ON "webhook_endpoint_secrets" USING btree ("endpoint_id") WHERE "webhook_endpoint_secrets"."status" = 'active';--> statement-breakpoint
CREATE INDEX "webhook_endpoint_secrets_endpoint_idx" ON "webhook_endpoint_secrets" USING btree ("organization_id","endpoint_id","status");--> statement-breakpoint
CREATE INDEX "webhook_endpoint_secrets_created_by_idx" ON "webhook_endpoint_secrets" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "outgoing_events_occurred_idx" ON "outgoing_events" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_due_idx" ON "webhook_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_queued_idx" ON "webhook_deliveries" USING btree ("status","queued_at");--> statement-breakpoint
CREATE INDEX "email_deliveries_due_idx" ON "email_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "email_deliveries_lease_idx" ON "email_deliveries" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "email_deliveries_member_idx" ON "email_deliveries" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "email_deliveries_created_idx" ON "email_deliveries" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "email_deliveries_unknown_idx" ON "email_deliveries" USING btree ("organization_id","completed_at") WHERE "email_deliveries"."status" = 'unknown';--> statement-breakpoint
CREATE INDEX "webhook_deliveries_lease_idx" ON "webhook_deliveries" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_endpoint_idx" ON "webhook_deliveries" USING btree ("organization_id","endpoint_id","created_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_event_idx" ON "webhook_deliveries" USING btree ("organization_id","event_id");--> statement-breakpoint
CREATE INDEX "report_schedules_due_idx" ON "report_schedules" USING btree ("status","next_run_on");--> statement-breakpoint
CREATE INDEX "report_schedules_owner_idx" ON "report_schedules" USING btree ("organization_id","owner_user_id");--> statement-breakpoint
CREATE INDEX "report_schedule_runs_notify_idx" ON "report_schedule_runs" USING btree ("notified_at","created_at");--> statement-breakpoint
CREATE INDEX "report_schedule_runs_export_idx" ON "report_schedule_runs" USING btree ("organization_id","export_id");--> statement-breakpoint
CREATE INDEX "automation_job_runs_started_idx" ON "automation_job_runs" USING btree ("job","started_at");--> statement-breakpoint
CREATE INDEX "notifications_report_export_idx" ON "notifications" USING btree ("organization_id","report_export_id");--> statement-breakpoint
-- The reminder shape (0058) gains two forms: a scheduled-report notice (exactly one target:
-- the export) and the coordinators' weekly overdue summary (no target, key overdue-summary:*).
-- Shape only: the new kinds cannot be named in this transaction.
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_reminder";--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_reminder" CHECK (("notifications"."reminder_key" IS NULL AND "notifications"."certificate_id" IS NULL
            AND "notifications"."cohort_id" IS NULL AND "notifications"."report_export_id" IS NULL)
       OR ("notifications"."reminder_key" IS NOT NULL AND char_length("notifications"."reminder_key") BETWEEN 1 AND 100
           AND "notifications"."assessment_request_id" IS NULL
           AND (num_nonnulls("notifications"."certificate_id", "notifications"."cohort_id", "notifications"."report_export_id") = 1
                OR ("notifications"."reminder_key" LIKE 'overdue-summary:%'
                    AND num_nonnulls("notifications"."certificate_id", "notifications"."cohort_id", "notifications"."report_export_id") = 0))));--> statement-breakpoint

-- ============================================================== B. Preflight (read only)
-- =====================================================================================
-- Stage 15 - automation with self-hosted n8n (docs/stage-15.1-design.md).
--
-- Role (created by scripts/db/bootstrap.mts BEFORE this migration; no table privileges):
--   credentialtrack_automation   automation API Lambda (called by n8n) -> app.automation_*
-- Required role configuration (bootstrap, Stage 15.3; checked below):
--   LOGIN NOINHERIT NOCREATEDB NOCREATEROLE, no superuser/BYPASSRLS, no role memberships,
--   ALTER ROLE credentialtrack_automation SET statement_timeout = '60s';
--   ALTER ROLE credentialtrack_automation SET idle_in_transaction_session_timeout = '60s';
-- The two timeouts make sure no automation statement or open transaction outlives 60 s - well
-- below the 2-minute e-mail lease and the 15-minute stale-run restart - so a worker that died
-- can never commit work after its run was restarted (job fencing, see automation_job_begin).
-- It can only EXECUTE its allow-list. It never receives an organization id from outside: every
-- function finds the organizations itself and returns ids and counts, never names or e-mails.
-- n8n itself has NO database access to this database.
-- =====================================================================================
DO $$
DECLARE
  r record;
BEGIN
  SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin,
         coalesce(rolconfig, '{}'::text[]) AS rolconfig INTO r
    FROM pg_catalog.pg_roles WHERE rolname = 'credentialtrack_automation';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Role credentialtrack_automation is missing: run `npm run db:bootstrap` before migrating';
  END IF;
  IF r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb THEN
    RAISE EXCEPTION 'Role credentialtrack_automation must not be superuser, BYPASSRLS, CREATEROLE or CREATEDB';
  END IF;
  IF NOT r.rolcanlogin THEN
    RAISE EXCEPTION 'Role credentialtrack_automation must be a LOGIN role (the automation API connects as it)';
  END IF;
  IF NOT ('statement_timeout=60s' = ANY (r.rolconfig)
          AND 'idle_in_transaction_session_timeout=60s' = ANY (r.rolconfig)) THEN
    RAISE EXCEPTION 'Role credentialtrack_automation needs statement_timeout and idle_in_transaction_session_timeout of 60s: run `npm run db:bootstrap` before migrating';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members a
               JOIN pg_catalog.pg_roles m ON m.oid = a.member
              WHERE m.rolname = 'credentialtrack_automation') THEN
    RAISE EXCEPTION 'Role credentialtrack_automation must not be a member of any role';
  END IF;
END $$;

-- ============================================================== C. Privileges, RLS
GRANT USAGE ON SCHEMA app TO credentialtrack_automation;

REVOKE ALL ON public.webhook_endpoints, public.webhook_endpoint_secrets, public.outgoing_events,
  public.webhook_deliveries, public.webhook_delivery_attempts, public.report_schedules,
  public.report_schedule_runs, public.automation_job_runs, public.email_deliveries,
  public.email_preferences
  FROM PUBLIC, credentialtrack_app, credentialtrack_automation;
GRANT SELECT ON public.webhook_endpoints, public.outgoing_events, public.webhook_deliveries,
  public.webhook_delivery_attempts, public.report_schedules, public.report_schedule_runs,
  public.email_preferences
  TO credentialtrack_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_endpoints, public.webhook_endpoint_secrets,
  public.outgoing_events, public.webhook_deliveries, public.webhook_delivery_attempts,
  public.report_schedules, public.report_schedule_runs, public.automation_job_runs,
  public.email_deliveries, public.email_preferences
  TO credentialtrack_rls;
-- No new privilege on existing tables: the helper role may already INSERT report_exports (0036)
-- and notifications (0045/0058); their guards, foreign keys and unique indexes still apply.

ALTER TABLE public.webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_endpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_endpoint_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_endpoint_secrets FORCE ROW LEVEL SECURITY;
ALTER TABLE public.outgoing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outgoing_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_delivery_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_delivery_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.report_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_schedules FORCE ROW LEVEL SECURITY;
ALTER TABLE public.report_schedule_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_schedule_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.automation_job_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_job_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.email_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE public.email_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_preferences FORCE ROW LEVEL SECURITY;

-- integrations:manage = owner, admin (as 0048/0049). Secrets, job runs and e-mail deliveries:
-- no app policy at all (only the helper role, inside the functions below).
CREATE POLICY webhook_endpoints_select ON public.webhook_endpoints FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));
CREATE POLICY outgoing_events_select ON public.outgoing_events FOR SELECT TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));
CREATE POLICY webhook_deliveries_select ON public.webhook_deliveries FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));
CREATE POLICY webhook_delivery_attempts_select ON public.webhook_delivery_attempts FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[]));
-- Schedules: your own (while you may export organization reports), or all of the
-- organization for owners and admins.
CREATE POLICY report_schedules_select ON public.report_schedules FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND ((owner_user_id = app.current_user_id()
               AND app.has_org_role(organization_id,
                     ARRAY['owner', 'admin', 'coordinator']::public.member_role[]))
              OR app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[])));
CREATE POLICY report_schedule_runs_select ON public.report_schedule_runs FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id()
         AND EXISTS (SELECT 1 FROM public.report_schedules s
                      WHERE s.organization_id = report_schedule_runs.organization_id
                        AND s.id = report_schedule_runs.schedule_id));
-- E-mail preference: only your OWN row in the current organization (changed only through
-- app.set_email_preference).
CREATE POLICY email_preferences_select ON public.email_preferences FOR SELECT
  TO credentialtrack_app
  USING (organization_id = app.current_org_id() AND user_id = app.current_user_id());

CREATE POLICY rls_helper_all ON public.webhook_endpoints AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.webhook_endpoint_secrets AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.outgoing_events AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.webhook_deliveries AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.webhook_delivery_attempts AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.report_schedules AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.report_schedule_runs AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.automation_job_runs AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.email_deliveries AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);
CREATE POLICY rls_helper_all ON public.email_preferences AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

CREATE TRIGGER webhook_endpoints_timestamps BEFORE INSERT OR UPDATE ON public.webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER webhook_endpoint_secrets_created_at BEFORE INSERT OR UPDATE
  ON public.webhook_endpoint_secrets FOR EACH ROW EXECUTE FUNCTION app.set_created_at();
CREATE TRIGGER report_schedules_timestamps BEFORE INSERT OR UPDATE ON public.report_schedules
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
CREATE TRIGGER email_preferences_timestamps BEFORE INSERT OR UPDATE ON public.email_preferences
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();

SET ROLE credentialtrack_rls;

-- ============================================================== D. Internal helpers
-- No grants: called only by the functions below.

-- The integration scope an event needs (the receiver could read the same data through the API).
CREATE FUNCTION app.webhook_event_scope(p_event_type text) RETURNS text
  LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT CASE
    WHEN p_event_type LIKE 'certificate.%' THEN 'certificates.read'
    WHEN p_event_type LIKE 'enrollment.%' OR p_event_type = 'training.overdue'
      THEN 'enrollments.read'
    ELSE NULL END $$;

-- The first run day strictly after p_after (UTC dates).
--   weekly  run_day 1..7 = ISO weekday (1 Monday)
--   monthly run_day 1..28 (29-31 refused: every month has the day)
CREATE FUNCTION app.report_schedule_next_run(p_frequency public.report_schedule_frequency,
                                             p_run_day smallint, p_after date) RETURNS date
  LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT CASE p_frequency
    WHEN 'weekly' THEN
      p_after + 1 + ((p_run_day - extract(isodow FROM p_after + 1)::integer + 7) % 7)
    ELSE
      CASE WHEN extract(day FROM p_after)::integer < p_run_day
           THEN date_trunc('month', p_after)::date + (p_run_day - 1)
           ELSE (date_trunc('month', p_after) + interval '1 month')::date + (p_run_day - 1) END
    END $$;

-- The same request hash as app.request_report_export (0036), so a scheduled run and an identical
-- manual request share one active export.
CREATE FUNCTION app.report_schedule_request_hash(p_org_id uuid, p_user_id uuid,
                                                 p_report_type public.report_export_type,
                                                 p_format public.report_export_format,
                                                 p_parameters jsonb) RETURNS text
  LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT encode(sha256(convert_to(concat_ws('|', p_org_id::text, p_user_id::text,
                                                  'organization', p_report_type::text,
                                                  p_format::text, '', p_parameters::text),
                                        'UTF8')), 'hex') $$;

-- Filters of a schedule: the same rule as app.request_report_export.
CREATE FUNCTION app.report_schedule_check_parameters(p_parameters jsonb) RETURNS void
  LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_parameters IS NULL OR jsonb_typeof(p_parameters) <> 'object'
     OR pg_column_size(p_parameters) > 2048
     OR EXISTS (SELECT 1 FROM jsonb_each(p_parameters) x
                 WHERE x.key !~ '^[a-zA-Z][a-zA-Z0-9]{0,39}$'
                    OR jsonb_typeof(x.value) NOT IN ('string', 'number', 'boolean')
                    OR (jsonb_typeof(x.value) = 'string'
                        AND (char_length(x.value #>> '{}') > 100
                             OR (x.value #>> '{}') ~ '[[:cntrl:]]'))) THEN
    RAISE EXCEPTION 'Invalid report filters' USING ERRCODE = '22023';
  END IF;
END $$;

-- Decision E2: the ONLY notification kinds that may be e-mailed (backend allowlist; keep in step
-- with the CHECK email_deliveries_kind). Assessment notifications are deliberately not listed;
-- scheduled_report is not listed either (decision E6: report notices are in-app only).
-- Text comparison: the new kinds cannot be used as enum values in this migration.
CREATE FUNCTION app.email_notification_kind_allowed(p_kind text) RETURNS boolean
  LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT coalesce(p_kind IN ('certificate_expiry', 'cohort_ending', 'training_overdue',
                                   'overdue_summary'), false) $$;

-- Internal: one more dead letter (or a 410) for an endpoint. Same rule wherever it happens
-- (result reported, or lease ran out on the last attempt): 5 in a row, or 'gone', disables the
-- endpoint (audited). Called with the delivery row already locked; locks the endpoint row.
CREATE FUNCTION app.webhook_endpoint_count_failure(p_org_id uuid, p_endpoint_id uuid,
                                                   p_gone boolean) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_failures smallint;
BEGIN
  UPDATE public.webhook_endpoints w
     SET consecutive_failures = least(w.consecutive_failures + 1, 1000)
   WHERE w.organization_id = p_org_id AND w.id = p_endpoint_id
  RETURNING w.consecutive_failures INTO v_failures;
  IF p_gone OR v_failures >= 5 THEN
    UPDATE public.webhook_endpoints w
       SET status = 'disabled', disabled_at = clock_timestamp(),
           disabled_reason = CASE WHEN p_gone THEN 'gone' ELSE 'too_many_failures' END
     WHERE w.organization_id = p_org_id AND w.id = p_endpoint_id AND w.status = 'active';
    IF FOUND THEN
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      VALUES (p_org_id, NULL, 'webhook.endpoint_disabled', 'webhook_endpoint',
              p_endpoint_id::text,
              jsonb_build_object('reason', CASE WHEN p_gone THEN 'gone'
                                                ELSE 'too_many_failures' END));
    END IF;
  END IF;
END $$;

-- Web: the caller may manage this endpoint (integration admin of the current organization).
CREATE FUNCTION app.webhook_endpoint_lock_for_admin(p_org_id uuid, p_endpoint_id uuid)
  RETURNS public.webhook_endpoints
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_w public.webhook_endpoints;
BEGIN
  PERFORM app.integration_admin_check(p_org_id);
  SELECT * INTO v_w FROM public.webhook_endpoints w
   WHERE w.organization_id = p_org_id AND w.id = p_endpoint_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Webhook endpoint not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_w;
END $$;

-- Web: event types allowed for this integration (each needs the integration's read scope).
CREATE FUNCTION app.webhook_check_event_types(p_i public.integrations, p_event_types text[])
  RETURNS void
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_type text;
BEGIN
  IF p_event_types IS NULL OR cardinality(p_event_types) NOT BETWEEN 1 AND 9
     OR array_position(p_event_types, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Choose between 1 and 9 events' USING ERRCODE = '22023';
  END IF;
  FOREACH v_type IN ARRAY p_event_types LOOP
    IF app.webhook_event_scope(v_type) IS NOT NULL
       AND NOT (app.webhook_event_scope(v_type) = ANY (p_i.scopes)) THEN
      RAISE EXCEPTION 'The integration needs the % scope for %', app.webhook_event_scope(v_type),
        v_type USING ERRCODE = '22023';
    END IF;
  END LOOP;
END $$;

-- ============================================================== E. Outgoing events
-- Records ONE event (ids and codes only) and one delivery per active endpoint that listens for
-- it - only when such an endpoint exists, so organizations without webhooks pay one indexed
-- lookup. The same dedupe key is recorded once (retries, races, trigger + job). Returns the
-- number of deliveries created. p_only_endpoint: a test ping for one endpoint.
-- Only endpoints with an ACTIVE signing secret count (B2): nothing is queued that could not be
-- signed. An endpoint without one simply receives nothing until a secret is added.
CREATE FUNCTION app.outgoing_event_emit(p_org_id uuid, p_event_type text, p_dedupe_key text,
                                        p_data jsonb, p_only_endpoint uuid DEFAULT NULL)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_scope text := app.webhook_event_scope(p_event_type);
  v_event uuid;
  v_count integer;
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM public.webhook_endpoints w
         JOIN public.integrations i
           ON i.organization_id = w.organization_id AND i.id = w.integration_id
         JOIN public.organizations o ON o.id = w.organization_id
        WHERE w.organization_id = p_org_id AND w.status = 'active'
          AND (p_only_endpoint IS NULL OR w.id = p_only_endpoint)
          AND p_event_type = ANY (w.event_types)
          AND i.status = 'active' AND o.status = 'active'
          AND (v_scope IS NULL OR v_scope = ANY (i.scopes))
          AND EXISTS (SELECT 1 FROM public.webhook_endpoint_secrets s
                       WHERE s.organization_id = w.organization_id AND s.endpoint_id = w.id
                         AND s.status = 'active')) THEN
    RETURN 0;
  END IF;
  INSERT INTO public.outgoing_events (organization_id, event_type, dedupe_key, data)
  VALUES (p_org_id, p_event_type, p_dedupe_key, p_data)
  ON CONFLICT (organization_id, dedupe_key) DO NOTHING
  RETURNING id INTO v_event;
  IF v_event IS NULL THEN
    RETURN 0;
  END IF;
  INSERT INTO public.webhook_deliveries (organization_id, endpoint_id, event_id)
  SELECT w.organization_id, w.id, v_event
    FROM public.webhook_endpoints w
    JOIN public.integrations i
      ON i.organization_id = w.organization_id AND i.id = w.integration_id
   WHERE w.organization_id = p_org_id AND w.status = 'active'
     AND (p_only_endpoint IS NULL OR w.id = p_only_endpoint)
     AND p_event_type = ANY (w.event_types)
     AND i.status = 'active'
     AND (v_scope IS NULL OR v_scope = ANY (i.scopes))
     -- B2: nothing is queued for an endpoint that cannot be signed for.
     AND EXISTS (SELECT 1 FROM public.webhook_endpoint_secrets s
                  WHERE s.organization_id = w.organization_id AND s.endpoint_id = w.id
                    AND s.status = 'active')
  ON CONFLICT (endpoint_id, event_id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

-- AFTER trigger on certificates: issued (new valid certificate), revoked (valid -> revoked).
CREATE FUNCTION app.certificates_outgoing_events() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status = 'valid' THEN
    PERFORM app.outgoing_event_emit(NEW.organization_id, 'certificate.issued',
      'certificate.issued:' || NEW.id,
      jsonb_build_object('certificateId', NEW.id, 'enrollmentId', NEW.enrollment_id,
                         'programId', NEW.program_id, 'learnerId', NEW.learner_user_id,
                         'issuedAt', NEW.issued_at, 'expiresAt', NEW.expires_at));
  ELSIF TG_OP = 'UPDATE' AND OLD.status = 'valid' AND NEW.status = 'revoked' THEN
    PERFORM app.outgoing_event_emit(NEW.organization_id, 'certificate.revoked',
      'certificate.revoked:' || NEW.id,
      jsonb_build_object('certificateId', NEW.id, 'enrollmentId', NEW.enrollment_id,
                         'programId', NEW.program_id, 'learnerId', NEW.learner_user_id,
                         'revokedAt', NEW.revoked_at));
  END IF;
  RETURN NULL;
END $$;

-- AFTER trigger on enrollments: created, completed (active -> completed), withdrawn.
CREATE FUNCTION app.enrollments_outgoing_events() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM app.outgoing_event_emit(NEW.organization_id, 'enrollment.created',
      'enrollment.created:' || NEW.id,
      jsonb_build_object('enrollmentId', NEW.id, 'cohortId', NEW.cohort_id,
                         'learnerId', NEW.user_id, 'status', NEW.status));
  ELSIF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status
        AND NEW.status IN ('completed', 'withdrawn') THEN
    PERFORM app.outgoing_event_emit(NEW.organization_id, 'enrollment.' || NEW.status::text,
      'enrollment.' || NEW.status::text || ':' || NEW.id || ':'
        || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS'),
      jsonb_build_object('enrollmentId', NEW.id, 'cohortId', NEW.cohort_id,
                         'learnerId', NEW.user_id, 'status', NEW.status));
  END IF;
  RETURN NULL;
END $$;

-- ============================================================== F. Automation role
-- Every function: no organization id from the caller, counts/ids only, safe to run twice or at
-- the same time (unique keys, SKIP LOCKED, claim tokens).

-- ---- job runs (idempotency of n8n calls; platform level, so not in audit_events)
--   started  run it now (new key, or an earlier failed/stale run of the same key)
--   done     already finished: result = the stored counts; do NOT run again
--   busy     the same key is running (started < 15 minutes ago): try later
-- Fencing: every start (first or restart of a stale/failed run) gets a new execution number.
-- Only the worker holding the CURRENT execution can finish the run; an old worker that was
-- presumed dead and comes back late gets false from automation_job_finish and changes nothing.
-- (The job functions themselves are safe to run twice, so overlapping work is harmless.)
-- Fenced transaction (Automation API, Stage 15.4): job_begin commits in its OWN transaction;
-- the job function and automation_job_finish then run in ONE transaction, which the API rolls
-- back completely when job_finish returns false (HTTP 409 superseded). So a fenced-out worker
-- never commits any database side effect. The 60 s role timeouts (preflight) and the 30 s
-- Lambda timeout bound how long a worker can live. External sends are NOT covered by this
-- fence and keep their own per-row guarantees: e-mails at most once per notification (claim
-- token, 2-minute lease, expired -> 'unknown', never resent), webhooks at least once
-- (claim token, 5-minute lease, receivers drop duplicates by X-CT-Delivery-Id).
CREATE FUNCTION app.automation_job_begin(p_job text, p_idempotency_key text)
  RETURNS TABLE (run_id uuid, execution integer, state text, result jsonb)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_id uuid;
  v record;
BEGIN
  INSERT INTO public.automation_job_runs (job, idempotency_key)
  VALUES (p_job, p_idempotency_key)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT v_id, 1, 'started'::text, NULL::jsonb;
    RETURN;
  END IF;
  SELECT * INTO v FROM public.automation_job_runs r
   WHERE r.idempotency_key = p_idempotency_key FOR UPDATE;
  IF v.job IS DISTINCT FROM p_job THEN
    RAISE EXCEPTION 'idempotency_key_reused' USING ERRCODE = '22023';
  END IF;
  -- Time after the row lock (as 0054), not the transaction start.
  IF v.status = 'succeeded' THEN
    RETURN QUERY SELECT v.id, v.execution, 'done'::text, v.result;
  ELSIF v.status = 'running' AND v.started_at > clock_timestamp() - interval '15 minutes' THEN
    RETURN QUERY SELECT v.id, v.execution, 'busy'::text, NULL::jsonb;
  ELSE
    UPDATE public.automation_job_runs r
       SET status = 'running', execution = r.execution + 1, started_at = clock_timestamp(),
           finished_at = NULL, result = NULL, error_code = NULL
     WHERE r.id = v.id;
    RETURN QUERY SELECT v.id, v.execution + 1, 'started'::text, NULL::jsonb;
  END IF;
END $$;

-- Returns true when this execution's result was recorded; false when the run was finished
-- already or restarted by a newer execution (fenced out: the caller must not report success).
CREATE FUNCTION app.automation_job_finish(p_run_id uuid, p_execution integer,
                                          p_succeeded boolean, p_result jsonb,
                                          p_error_code text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  UPDATE public.automation_job_runs r
     SET status = CASE WHEN p_succeeded THEN 'succeeded' ELSE 'failed' END,
         finished_at = clock_timestamp(),
         result = CASE WHEN p_succeeded THEN p_result ELSE NULL END,
         error_code = CASE WHEN p_succeeded THEN NULL
                           WHEN p_error_code ~ '^[a-z][a-z0-9_]{0,63}$' THEN p_error_code
                           ELSE 'internal' END
   WHERE r.id = p_run_id AND r.execution = p_execution AND r.status = 'running';
  RETURN FOUND;
END $$;

-- n8n's error workflow reports a failed workflow: a code only (never the error text, inputs or
-- outputs). At most 100 per hour are kept; more are dropped (returns false).
CREATE FUNCTION app.automation_record_workflow_error(p_workflow text, p_error_code text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF p_workflow IS NULL OR p_workflow !~ '^[a-z][a-z0-9_]{0,40}$' THEN
    RAISE EXCEPTION 'Invalid workflow code' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM public.automation_job_runs r
       WHERE r.job = 'workflow_error' AND r.started_at > now() - interval '1 hour') >= 100 THEN
    RETURN false;
  END IF;
  INSERT INTO public.automation_job_runs (job, idempotency_key, status, result, error_code,
                                          finished_at)
  VALUES ('workflow_error', 'workflow-error:' || gen_random_uuid(), 'failed',
          jsonb_build_object('workflow', p_workflow),
          CASE WHEN p_error_code ~ '^[a-z][a-z0-9_]{0,63}$' THEN p_error_code
               ELSE 'unknown' END,
          now());
  RETURN true;
END $$;

-- ---- overdue training (decision E5)
-- Overdue = the cohort's last day has passed, the enrollment is still active (not completed,
-- not withdrawn), cohort active or completed, program active. Same "who" rules as 0058.
--   learner      'training_overdue' 1 day after the last day (key ...:1) and 7 days after
--                (key ...:7). Only the CURRENT window: day 1-6 -> :1, day 7-30 -> :7; nothing
--                after 30 days (first run, long outage). Target: the cohort (my-training page).
--   coordinator  'overdue_summary' once per ISO week (key overdue-summary:<Monday>) while the
--                organization has overdue enrollments whose last day was within 90 days.
--                The title holds a count only. Sent to the organization's active coordinators;
--                if it has none, to its active owners and admins instead (never to anyone of
--                another organization).
CREATE FUNCTION app.automation_create_overdue_notices(p_batch_size integer)
  RETURNS TABLE (checked integer, created integer, learner_notices integer, summaries integer,
                 skipped integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s' SET plan_cache_mode = 'force_custom_plan'
  AS $$
#variable_conflict use_column
DECLARE
  v_today date := (now() AT TIME ZONE 'UTC')::date;
  v_monday date := date_trunc('week', (now() AT TIME ZONE 'UTC'))::date;
  v_id uuid;
  v_ids uuid[] := '{}';
  v_checked integer := 0;
  v_skipped integer := 0;
  v_waits integer := 0;
  r record;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;

  FOR r IN
    WITH overdue AS (
      SELECT e.organization_id, e.user_id, k.id AS cohort_id, k.name::text AS cohort_name,
             k.end_date
        FROM public.enrollments e
        JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
        JOIN public.programs p ON p.organization_id = k.organization_id AND p.id = k.program_id
        JOIN public.memberships m
          ON m.organization_id = e.organization_id AND m.user_id = e.user_id
        JOIN public.organizations o ON o.id = e.organization_id
       WHERE e.status = 'active' AND k.status IN ('active', 'completed') AND p.status = 'active'
         AND k.end_date < v_today AND k.end_date >= v_today - 90
         AND m.status = 'active' AND m.role = 'learner' AND m.created_at <= e.created_at
         AND o.status = 'active')
    SELECT d.*
      FROM (
        SELECT v.organization_id, v.user_id,
               'training_overdue'::public.notification_kind AS kind,
               'Your training in "' || v.cohort_name || '" was due on '
                 || to_char(v.end_date, 'FMDD FMMonth YYYY') AS title,
               v.cohort_id,
               'overdue:' || v.cohort_id || ':' || to_char(v.end_date, 'YYYY-MM-DD') || ':'
                 || CASE WHEN v_today >= v.end_date + 7 THEN '7' ELSE '1' END AS reminder_key,
               v.end_date AS due
          FROM overdue v
         WHERE v.end_date >= v_today - 30
        UNION ALL
        SELECT c.organization_id, c.user_id, 'overdue_summary'::public.notification_kind,
               s.n || CASE WHEN s.n = 1 THEN ' learner has' ELSE ' learners have' END
                 || ' overdue training',
               NULL::uuid,
               'overdue-summary:' || to_char(v_monday, 'YYYY-MM-DD'),
               v_monday
          FROM (SELECT organization_id, count(*) AS n FROM overdue GROUP BY organization_id) s
          -- Recipients: the organization's active coordinators; only when it has none, its
          -- active owners and admins. Same organization only (join + membership FK); one
          -- membership row per person, and the unique reminder key, so one notice per week.
          JOIN public.memberships c
            ON c.organization_id = s.organization_id AND c.status = 'active'
           AND (c.role = 'coordinator'
                OR (c.role IN ('owner', 'admin')
                    AND NOT EXISTS (SELECT 1 FROM public.memberships x
                                     WHERE x.organization_id = s.organization_id
                                       AND x.status = 'active' AND x.role = 'coordinator')))
      ) d
     WHERE NOT EXISTS (SELECT 1 FROM public.notifications x
                        WHERE x.organization_id = d.organization_id AND x.user_id = d.user_id
                          AND x.reminder_key = d.reminder_key)
     ORDER BY d.due, d.reminder_key, d.user_id
     LIMIT p_batch_size
  LOOP
    v_checked := v_checked + 1;
    BEGIN
      INSERT INTO public.notifications (organization_id, user_id, kind, title, cohort_id,
                                        reminder_key)
      VALUES (r.organization_id, r.user_id, r.kind, r.title, r.cohort_id, r.reminder_key)
      ON CONFLICT (organization_id, user_id, reminder_key) WHERE reminder_key IS NOT NULL
        DO NOTHING
      RETURNING id INTO v_id;
      IF v_id IS NOT NULL THEN
        v_ids := v_ids || v_id;
      END IF;
    EXCEPTION
      WHEN foreign_key_violation THEN
        v_skipped := v_skipped + 1;
      WHEN lock_not_available OR deadlock_detected THEN
        v_skipped := v_skipped + 1;
        v_waits := v_waits + 1;
    END;
    EXIT WHEN v_waits >= 3;
  END LOOP;

  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id,
                                   details)
  SELECT n.organization_id, NULL, 'automation.overdue_notices_created', 'organization',
         n.organization_id::text,
         jsonb_build_object('learnerNotices', count(*) FILTER (WHERE n.cohort_id IS NOT NULL),
                            'summaries', count(*) FILTER (WHERE n.cohort_id IS NULL))
    FROM public.notifications n
   WHERE n.id = ANY (v_ids)
   GROUP BY n.organization_id;

  RETURN QUERY
    SELECT v_checked, (count(*))::integer,
           (count(*) FILTER (WHERE n.cohort_id IS NOT NULL))::integer,
           (count(*) FILTER (WHERE n.cohort_id IS NULL))::integer, v_skipped
      FROM public.notifications n
     WHERE n.id = ANY (v_ids);
END $$;

-- ---- scheduled reports (decision E6)
-- Queues one export per due schedule, AS the schedule's owner, through the existing export
-- queue (report_exports + the existing worker). The owner must still be allowed to export
-- organization reports, else the schedule is paused (permission_lost). Busy organizations or
-- owners (the 5 / 2 in-progress limits of 0036) wait for the next call; the schedule is not
-- moved on. After a long pause only ONE run is made (next_run_on is computed from today).
CREATE FUNCTION app.automation_queue_scheduled_reports(p_batch_size integer)
  RETURNS TABLE (checked integer, queued integer, waiting integer, paused integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s'
  AS $$
#variable_conflict use_column
DECLARE
  v_today date := (now() AT TIME ZONE 'UTC')::date;
  v_checked integer := 0;
  v_queued integer := 0;
  v_waiting integer := 0;
  v_paused integer := 0;
  v_hash text;
  v_export uuid;
  s record;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 100 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 100' USING ERRCODE = '22023';
  END IF;
  FOR s IN
    SELECT * FROM public.report_schedules x
     WHERE x.status = 'active' AND x.next_run_on <= v_today
     ORDER BY x.next_run_on, x.id
     LIMIT p_batch_size
       FOR UPDATE SKIP LOCKED
  LOOP
    v_checked := v_checked + 1;
    IF NOT app.report_export_requester_allowed(s.organization_id, s.owner_user_id,
                                               'organization') THEN
      UPDATE public.report_schedules x SET status = 'paused', paused_reason = 'permission_lost'
       WHERE x.id = s.id;
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      VALUES (s.organization_id, NULL, 'report.schedule_paused', 'report_schedule', s.id::text,
              jsonb_build_object('reason', 'permission_lost'));
      v_paused := v_paused + 1;
      CONTINUE;
    END IF;

    PERFORM app.lock_report_exports(s.organization_id);
    v_hash := app.report_schedule_request_hash(s.organization_id, s.owner_user_id,
                                               s.report_type, s.format, s.parameters);
    SELECT r.id INTO v_export FROM public.report_exports r
     WHERE r.request_hash = v_hash AND r.status IN ('queued', 'running');
    IF NOT FOUND THEN
      IF (SELECT count(*) FROM public.report_exports r
           WHERE r.organization_id = s.organization_id AND r.status IN ('queued', 'running')) >= 5
         OR (SELECT count(*) FROM public.report_exports r
              WHERE r.organization_id = s.organization_id
                AND r.requested_by_user_id = s.owner_user_id
                AND r.status IN ('queued', 'running')) >= 2 THEN
        v_waiting := v_waiting + 1;
        CONTINUE;
      END IF;
      -- The export guard (0036) checks the session's organization and user, as for the
      -- integration processor (0049/0054): set them for this transaction only.
      PERFORM set_config('app.org_id', s.organization_id::text, true),
              set_config('app.user_id', s.owner_user_id::text, true);
      INSERT INTO public.report_exports (organization_id, requested_by_user_id, scope,
                                         report_type, format, parameters, request_hash)
      VALUES (s.organization_id, s.owner_user_id, 'organization', s.report_type, s.format,
              s.parameters, v_hash)
      RETURNING id INTO v_export;
      PERFORM set_config('app.org_id', '', true), set_config('app.user_id', '', true);
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      VALUES (s.organization_id, s.owner_user_id, 'report.export_requested', 'report_export',
              v_export::text,
              jsonb_build_object('report', s.report_type, 'format', s.format,
                                 'scope', 'organization', 'scheduleId', s.id,
                                 'filters', app.report_export_safe_filters(s.parameters)));
    END IF;

    INSERT INTO public.report_schedule_runs (organization_id, schedule_id, run_on, export_id)
    VALUES (s.organization_id, s.id, v_today, v_export)
    ON CONFLICT (schedule_id, run_on) DO NOTHING;
    UPDATE public.report_schedules x
       SET next_run_on = app.report_schedule_next_run(x.frequency, x.run_day, v_today),
           last_queued_at = now()
     WHERE x.id = s.id;
    v_queued := v_queued + 1;
  END LOOP;
  RETURN QUERY SELECT v_checked, v_queued, v_waiting, v_paused;
END $$;

-- In-app notice to the schedule's owner when the export of a run is ready or failed. The link
-- is the existing exports page and download route (nothing is attached or e-mailed).
CREATE FUNCTION app.automation_notify_scheduled_reports(p_batch_size integer)
  RETURNS TABLE (checked integer, created integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s'
  AS $$
#variable_conflict use_column
DECLARE
  v_checked integer := 0;
  v_created integer := 0;
  v_id uuid;
  r record;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT u.id AS run_id, u.organization_id, s.owner_user_id, e.id AS export_id, e.status,
           e.report_type, m.status AS member_status
      FROM public.report_schedule_runs u
      JOIN public.report_schedules s
        ON s.organization_id = u.organization_id AND s.id = u.schedule_id
      LEFT JOIN public.report_exports e
        ON e.organization_id = u.organization_id AND e.id = u.export_id
      LEFT JOIN public.memberships m
        ON m.organization_id = s.organization_id AND m.user_id = s.owner_user_id
     WHERE u.notified_at IS NULL
       AND (e.id IS NULL OR e.status IN ('ready', 'failed', 'expired'))
     ORDER BY u.created_at, u.id
     LIMIT p_batch_size
       FOR UPDATE OF u SKIP LOCKED
  LOOP
    v_checked := v_checked + 1;
    IF r.export_id IS NOT NULL AND r.member_status = 'active' AND r.status <> 'expired' THEN
      INSERT INTO public.notifications (organization_id, user_id, kind, title, report_export_id,
                                        reminder_key)
      VALUES (r.organization_id, r.owner_user_id, 'scheduled_report'::public.notification_kind,
              'Your scheduled ' || replace(r.report_type::text, '_', ' ') || ' report '
                || CASE WHEN r.status = 'ready' THEN 'is ready' ELSE 'could not be created' END,
              r.export_id, 'report:' || r.export_id)
      ON CONFLICT (organization_id, user_id, reminder_key) WHERE reminder_key IS NOT NULL
        DO NOTHING
      RETURNING id INTO v_id;
      IF v_id IS NOT NULL THEN
        v_created := v_created + 1;
      END IF;
    END IF;
    UPDATE public.report_schedule_runs u SET notified_at = now() WHERE u.id = r.run_id;
  END LOOP;
  RETURN QUERY SELECT v_checked, v_created;
END $$;

-- ---- time-based webhook events (certificate.expiring / .expired, training.overdue)
-- Only for organizations with an active endpoint that listens for the event (others are not
-- even scanned). The dedupe key makes every event happen once.
CREATE FUNCTION app.automation_emit_time_events(p_batch_size integer)
  RETURNS TABLE (checked integer, deliveries integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET plan_cache_mode = 'force_custom_plan'
  AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := now();
  v_today date := (now() AT TIME ZONE 'UTC')::date;
  v_checked integer := 0;
  v_deliveries integer := 0;
  r record;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    WITH listening AS (
      SELECT DISTINCT w.organization_id, t.event_type
        FROM public.webhook_endpoints w
        JOIN public.integrations i
          ON i.organization_id = w.organization_id AND i.id = w.integration_id
        CROSS JOIN LATERAL unnest(w.event_types) AS t(event_type)
       WHERE w.status = 'active' AND i.status = 'active'
         AND t.event_type IN ('certificate.expiring', 'certificate.expired', 'training.overdue'))
    SELECT d.* FROM (
      SELECT c.organization_id, 'certificate.expiring'::text AS event_type,
             'certificate.expiring:' || c.id || ':'
               || to_char(c.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS dedupe_key,
             jsonb_build_object('certificateId', c.id, 'enrollmentId', c.enrollment_id,
                                'programId', c.program_id, 'learnerId', c.learner_user_id,
                                'expiresAt', c.expires_at) AS data
        FROM public.certificates c
        JOIN listening l
          ON l.organization_id = c.organization_id AND l.event_type = 'certificate.expiring'
       WHERE c.status = 'valid' AND c.expires_at > v_now
         AND c.expires_at <= v_now + interval '30 days'
         -- B4: not when a later valid certificate of the same program replaced it (as 0058).
         AND NOT EXISTS (SELECT 1 FROM public.certificates n
                          WHERE n.organization_id = c.organization_id
                            AND n.learner_user_id = c.learner_user_id
                            AND n.program_id = c.program_id AND n.status = 'valid'
                            AND (n.expires_at IS NULL OR n.expires_at > c.expires_at))
      UNION ALL
      SELECT c.organization_id, 'certificate.expired',
             'certificate.expired:' || c.id || ':'
               || to_char(c.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
             jsonb_build_object('certificateId', c.id, 'enrollmentId', c.enrollment_id,
                                'programId', c.program_id, 'learnerId', c.learner_user_id,
                                'expiresAt', c.expires_at)
        FROM public.certificates c
        JOIN listening l
          ON l.organization_id = c.organization_id AND l.event_type = 'certificate.expired'
       WHERE c.status = 'valid' AND c.expires_at <= v_now
         AND c.expires_at > v_now - interval '7 days'
         AND NOT EXISTS (SELECT 1 FROM public.certificates n
                          WHERE n.organization_id = c.organization_id
                            AND n.learner_user_id = c.learner_user_id
                            AND n.program_id = c.program_id AND n.status = 'valid'
                            AND (n.expires_at IS NULL OR n.expires_at > c.expires_at))
      UNION ALL
      SELECT e.organization_id, 'training.overdue',
             'training.overdue:' || e.id || ':' || to_char(k.end_date, 'YYYY-MM-DD'),
             jsonb_build_object('enrollmentId', e.id, 'cohortId', k.id, 'learnerId', e.user_id,
                                'dueDate', to_char(k.end_date, 'YYYY-MM-DD'))
        FROM public.enrollments e
        JOIN public.cohorts k ON k.organization_id = e.organization_id AND k.id = e.cohort_id
        JOIN listening l
          ON l.organization_id = e.organization_id AND l.event_type = 'training.overdue'
       WHERE e.status = 'active' AND k.status IN ('active', 'completed')
         AND k.end_date < v_today AND k.end_date >= v_today - 30
    ) d
     WHERE NOT EXISTS (SELECT 1 FROM public.outgoing_events x
                        WHERE x.organization_id = d.organization_id
                          AND x.dedupe_key = d.dedupe_key)
     ORDER BY d.dedupe_key
     LIMIT p_batch_size
  LOOP
    v_checked := v_checked + 1;
    v_deliveries := v_deliveries + app.outgoing_event_emit(r.organization_id, r.event_type,
                                                           r.dedupe_key, r.data);
  END LOOP;
  RETURN QUERY SELECT v_checked, v_deliveries;
END $$;

-- ---- outgoing webhook deliveries (decision E7)
-- Claim up to p_limit due deliveries (5-minute lease). First: leases that ran out are closed
-- (lease_expired -> retry, or dead letter + audit on the last attempt), and deliveries of
-- archived integrations fail. Each claimed delivery is checked again with the integration guard
-- of 0048 (active integration and organization, scope, acting member); a refused one fails
-- permanently. Only endpoints with an active signing secret are served (B2).
-- Time: lease checks use clock_timestamp() AFTER the row lock (as 0054), never the transaction
-- start. Locks: SKIP LOCKED everywhere, lock_timeout 2 s for the guard's integration lock (B5).
-- Returns what the API Lambda needs to build and sign the request - NOT the secret: that comes
-- from app.automation_delivery_secrets, only for a current claim.
CREATE FUNCTION app.automation_claim_deliveries(p_limit integer)
  RETURNS TABLE (delivery_id uuid, claim_token uuid, attempt smallint, organization_id uuid,
                 endpoint_id uuid, url text, event_id uuid, event_type text,
                 occurred_at timestamptz, data jsonb)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s'
  AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 10);
  v_token uuid;
  v_code text;
  v_dead boolean;
  v_attempts smallint;
  v_replay smallint;
  r record;
BEGIN
  FOR r IN
    SELECT d.organization_id, d.id, d.endpoint_id
      FROM public.webhook_deliveries d
     WHERE d.status = 'sending' AND d.lease_expires_at <= clock_timestamp()
     ORDER BY d.lease_expires_at
     LIMIT 100
       FOR UPDATE SKIP LOCKED
  LOOP
    -- Re-read after the lock: the lease may have been finished or renewed meanwhile.
    SELECT d.attempts >= d.max_attempts, d.attempts, d.replay_count
      INTO v_dead, v_attempts, v_replay
      FROM public.webhook_deliveries d
     WHERE d.organization_id = r.organization_id AND d.id = r.id
       AND d.status = 'sending' AND d.lease_expires_at <= clock_timestamp();
    CONTINUE WHEN NOT FOUND;
    UPDATE public.webhook_delivery_attempts a
       SET finished_at = clock_timestamp(), outcome = 'lease_expired', error_code = 'lease_expired'
     WHERE a.organization_id = r.organization_id AND a.delivery_id = r.id
       AND a.replay_no = v_replay AND a.attempt_no = v_attempts AND a.finished_at IS NULL;
    UPDATE public.webhook_deliveries d
       SET status = CASE WHEN v_dead THEN 'dead_lettered'::public.webhook_delivery_status
                         ELSE 'retrying'::public.webhook_delivery_status END,
           claim_token = NULL, lease_expires_at = NULL,
           completed_at = CASE WHEN v_dead THEN clock_timestamp() END,
           next_attempt_at = clock_timestamp(), last_error_code = 'lease_expired',
           updated_at = clock_timestamp()
     WHERE d.organization_id = r.organization_id AND d.id = r.id;
    IF v_dead THEN
      -- B6: same audit entry as a dead letter reported through a result.
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      VALUES (r.organization_id, NULL, 'webhook.delivery_dead_lettered', 'webhook_delivery',
              r.id::text, jsonb_build_object('endpointId', r.endpoint_id,
                                             'errorCode', 'lease_expired'));
      -- Finding 4: the same endpoint health rule as a dead letter through a result.
      PERFORM app.webhook_endpoint_count_failure(r.organization_id, r.endpoint_id, false);
    END IF;
  END LOOP;

  -- B5: only rows nobody else holds; a locked row is handled by a later call.
  UPDATE public.webhook_deliveries d
     SET status = 'failed', completed_at = clock_timestamp(),
         last_error_code = 'integration_archived', updated_at = clock_timestamp()
   WHERE d.id IN (SELECT x.id
                    FROM public.webhook_deliveries x
                    JOIN public.webhook_endpoints w
                      ON w.organization_id = x.organization_id AND w.id = x.endpoint_id
                    JOIN public.integrations i
                      ON i.organization_id = w.organization_id AND i.id = w.integration_id
                   WHERE x.status IN ('pending', 'retrying') AND i.status = 'archived'
                   LIMIT 1000
                     FOR UPDATE OF x SKIP LOCKED);

  FOR r IN
    SELECT d.organization_id, d.id, d.endpoint_id, d.event_id,
           w.url, w.integration_id, ev.event_type, ev.occurred_at, ev.data
      FROM public.webhook_deliveries d
      JOIN public.webhook_endpoints w
        ON w.organization_id = d.organization_id AND w.id = d.endpoint_id
      JOIN public.integrations i
        ON i.organization_id = w.organization_id AND i.id = w.integration_id
      JOIN public.organizations o ON o.id = d.organization_id
      JOIN public.outgoing_events ev
        ON ev.organization_id = d.organization_id AND ev.id = d.event_id
     WHERE d.status IN ('pending', 'retrying') AND d.next_attempt_at <= clock_timestamp()
       AND w.status = 'active' AND i.status = 'active' AND o.status = 'active'
       AND EXISTS (SELECT 1 FROM public.webhook_endpoint_secrets s
                    WHERE s.organization_id = w.organization_id AND s.endpoint_id = w.id
                      AND s.status = 'active')
     ORDER BY d.next_attempt_at, d.created_at
     LIMIT v_limit
       FOR UPDATE OF d SKIP LOCKED
  LOOP
    -- Re-read after the lock (a parallel claim or result may have changed it).
    SELECT d.attempts, d.replay_count INTO v_attempts, v_replay
      FROM public.webhook_deliveries d
     WHERE d.organization_id = r.organization_id AND d.id = r.id
       AND d.status IN ('pending', 'retrying') AND d.next_attempt_at <= clock_timestamp();
    CONTINUE WHEN NOT FOUND;
    BEGIN
      PERFORM app.integration_guard(r.integration_id, app.webhook_event_scope(r.event_type),
                                    NULL);
    EXCEPTION
      WHEN insufficient_privilege THEN
        v_code := CASE WHEN SQLERRM ~ '^[a-z][a-z0-9_]{0,63}$' THEN SQLERRM
                       ELSE 'not_allowed' END;
        UPDATE public.webhook_deliveries d
           SET status = 'failed', completed_at = clock_timestamp(), last_error_code = v_code,
               updated_at = clock_timestamp()
         WHERE d.organization_id = r.organization_id AND d.id = r.id;
        CONTINUE;
      WHEN lock_not_available THEN
        CONTINUE; -- an admin is changing the integration: the next call tries again
    END;
    v_token := gen_random_uuid();
    UPDATE public.webhook_deliveries d
       SET status = 'sending', claim_token = v_token,
           lease_expires_at = clock_timestamp() + interval '5 minutes', attempts = d.attempts + 1,
           updated_at = clock_timestamp()
     WHERE d.organization_id = r.organization_id AND d.id = r.id;
    INSERT INTO public.webhook_delivery_attempts (organization_id, delivery_id, replay_no,
                                                  attempt_no, started_at)
    VALUES (r.organization_id, r.id, v_replay, v_attempts + 1, clock_timestamp());
    delivery_id := r.id; claim_token := v_token; attempt := (v_attempts + 1)::smallint;
    organization_id := r.organization_id; endpoint_id := r.endpoint_id; url := r.url;
    event_id := r.event_id; event_type := r.event_type; occurred_at := r.occurred_at;
    data := r.data;
    RETURN NEXT;
  END LOOP;
END $$;

-- The endpoint's usable signing secrets (active + retiring before retire_at; at most 2), ONLY
-- for a delivery that is currently claimed with this token. Encrypted: the Lambda decrypts with
-- KMS (encryption context bound to organization, endpoint and secret ids).
CREATE FUNCTION app.automation_delivery_secrets(p_delivery_id uuid, p_claim_token uuid)
  RETURNS TABLE (secret_id uuid, version smallint, kms_key_arn text, encrypted_data_key bytea,
                 iv bytea, ciphertext bytea, auth_tag bytea)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_d public.webhook_deliveries;
BEGIN
  SELECT * INTO v_d FROM public.webhook_deliveries d
   WHERE d.id = p_delivery_id AND d.status = 'sending' AND d.claim_token = p_claim_token
     AND d.lease_expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim_lost' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY
    SELECT s.id, s.version, s.kms_key_arn, s.encrypted_data_key, s.iv, s.ciphertext, s.auth_tag
      FROM public.webhook_endpoint_secrets s
     WHERE s.organization_id = v_d.organization_id AND s.endpoint_id = v_d.endpoint_id
       AND (s.status = 'active' OR (s.status = 'retiring' AND s.retire_at > clock_timestamp()))
     ORDER BY s.version DESC
     LIMIT 2;
END $$;

-- n8n's report of ONE send, through the API Lambda. The DATABASE decides what it means:
--   2xx                         succeeded
--   410                         failed (permanent) + endpoint disabled 'gone'
--   3xx                         failed (permanent) 'redirect_refused' (redirects never followed)
--   other HTTP status, or no
--   status + a network code     retry (1m, 5m, 30m, 2h, 6h, 12h, 24h), dead letter after the
--                               last attempt; 5 dead letters in a row disable the endpoint
-- Accepted only for the CURRENT claim (same token, still 'sending'); a late report after the
-- lease was taken over is refused (claim_lost) and changes nothing.
CREATE FUNCTION app.automation_record_delivery_result(p_delivery_id uuid, p_claim_token uuid,
                                                      p_http_status integer, p_error_code text,
                                                      p_duration_ms integer)
  RETURNS TABLE (delivery_status text, next_attempt_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_d public.webhook_deliveries;
  v_status public.webhook_delivery_status;
  v_outcome text;
  v_code text;
  v_next timestamptz;
BEGIN
  -- The token decides (B3): a result after the lease ran out is still accepted until another
  -- claim took the delivery over (then claim_token changed and this raises claim_lost).
  SELECT * INTO v_d FROM public.webhook_deliveries d
   WHERE d.id = p_delivery_id AND d.status = 'sending' AND d.claim_token = p_claim_token
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim_lost' USING ERRCODE = 'P0002';
  END IF;
  IF p_http_status IS NOT NULL AND p_http_status NOT BETWEEN 100 AND 599 THEN
    RAISE EXCEPTION 'Invalid HTTP status' USING ERRCODE = '22023';
  END IF;
  IF p_http_status IS NULL AND p_error_code IS NULL THEN
    RAISE EXCEPTION 'An HTTP status or an error code is needed' USING ERRCODE = '22023';
  END IF;

  IF p_http_status BETWEEN 200 AND 299 THEN
    v_status := 'succeeded'; v_outcome := 'succeeded'; v_code := NULL;
  ELSIF p_http_status = 410 THEN
    v_status := 'failed'; v_outcome := 'permanent_error'; v_code := 'gone';
  ELSIF p_http_status BETWEEN 300 AND 399 THEN
    v_status := 'failed'; v_outcome := 'permanent_error'; v_code := 'redirect_refused';
  ELSE
    v_outcome := 'retryable_error';
    v_code := CASE
      WHEN p_http_status IS NOT NULL THEN 'http_' || p_http_status
      WHEN p_error_code IN ('timeout', 'network_error', 'dns_error', 'tls_error',
                            'connection_refused', 'response_too_large', 'address_refused')
        THEN p_error_code
      ELSE 'network_error' END;
    IF v_d.attempts >= v_d.max_attempts THEN
      v_status := 'dead_lettered';
    ELSE
      v_status := 'retrying';
      v_next := clock_timestamp() + (ARRAY[interval '1 minute', interval '5 minutes', interval '30 minutes',
                               interval '2 hours', interval '6 hours', interval '12 hours',
                               interval '24 hours'])[least(v_d.attempts, 7)];
    END IF;
  END IF;

  UPDATE public.webhook_delivery_attempts a
     SET finished_at = clock_timestamp(), outcome = v_outcome,
         http_status = p_http_status::smallint, error_code = v_code,
         duration_ms = CASE WHEN p_duration_ms BETWEEN 0 AND 600000 THEN p_duration_ms END
   WHERE a.organization_id = v_d.organization_id AND a.delivery_id = v_d.id
     AND a.replay_no = v_d.replay_count AND a.attempt_no = v_d.attempts AND a.finished_at IS NULL;
  UPDATE public.webhook_deliveries d
     SET status = v_status, claim_token = NULL, lease_expires_at = NULL,
         completed_at = CASE WHEN v_status = 'retrying' THEN NULL ELSE clock_timestamp() END,
         next_attempt_at = coalesce(v_next, d.next_attempt_at),
         last_http_status = p_http_status::smallint, last_error_code = v_code, updated_at = clock_timestamp()
   WHERE d.organization_id = v_d.organization_id AND d.id = v_d.id;

  -- Endpoint health.
  IF v_status = 'succeeded' THEN
    UPDATE public.webhook_endpoints w SET consecutive_failures = 0
     WHERE w.organization_id = v_d.organization_id AND w.id = v_d.endpoint_id
       AND w.consecutive_failures <> 0;
  ELSIF v_code = 'gone' OR v_status = 'dead_lettered' THEN
    PERFORM app.webhook_endpoint_count_failure(v_d.organization_id, v_d.endpoint_id,
                                               v_code = 'gone');
    IF v_status = 'dead_lettered' THEN
      INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                       target_id, details)
      VALUES (v_d.organization_id, NULL, 'webhook.delivery_dead_lettered', 'webhook_delivery',
              v_d.id::text, jsonb_build_object('endpointId', v_d.endpoint_id,
                                               'errorCode', v_code));
    END IF;
  END IF;

  delivery_status := v_status::text; next_attempt_at := v_next;
  RETURN NEXT;
END $$;

-- ---- notification e-mails (decision E2, B1)
-- E-mail is a COPY of an in-app notification: one row per notification at most (unique key),
-- never the address or text (the address is read at send time, the text is a fixed template).
-- The API Lambda calls queue + claim + result itself and sends through its e-mail adapter (fake
-- locally; SES only behind the production gate). n8n only triggers the job and sees counts:
-- addresses never leave the backend.
--
-- Three rules decided in Stage 15.1:
--   allowlist    only the four reminder kinds (app.email_notification_kind_allowed + the CHECK
--                on email_deliveries.notification_kind). Assessment notifications and
--                scheduled-report notices (E6) are never e-mailed. Enforced HERE, not by n8n.
--   preference   only people whose email_preferences.reminder_emails is true (no row = off),
--                checked when queuing AND again when claiming. In-app notices are unaffected.
--   uncertain    a send whose outcome we cannot know becomes 'unknown': never resent
--                automatically, never called 'failed'.

-- Queue e-mails for recent notifications (not older than 24 hours, so a gate that is switched on
-- later never sends old news), still unread, of an allowed kind, for active members of active
-- organizations who switched reminder e-mails on. The app calls this ONLY while the e-mail gate
-- is open.
CREATE FUNCTION app.automation_queue_notification_emails(p_batch_size integer)
  RETURNS TABLE (checked integer, queued integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s'
  AS $$
#variable_conflict use_column
DECLARE
  v_checked integer := 0;
  v_queued integer := 0;
  r record;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT n.organization_id, n.user_id, n.id, n.kind::text AS kind
      FROM public.notifications n
      JOIN public.memberships m ON m.organization_id = n.organization_id AND m.user_id = n.user_id
      JOIN public.organizations o ON o.id = n.organization_id
      JOIN public.email_preferences p
        ON p.organization_id = n.organization_id AND p.user_id = n.user_id
     WHERE app.email_notification_kind_allowed(n.kind::text)
       AND p.reminder_emails
       AND n.created_at > clock_timestamp() - interval '24 hours'
       AND n.read_at IS NULL
       AND m.status = 'active' AND o.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM public.email_deliveries e WHERE e.notification_id = n.id)
     ORDER BY n.created_at, n.id
     LIMIT p_batch_size
  LOOP
    v_checked := v_checked + 1;
    BEGIN
      INSERT INTO public.email_deliveries (organization_id, user_id, notification_id,
                                           notification_kind)
      VALUES (r.organization_id, r.user_id, r.id, r.kind)
      ON CONFLICT (notification_id) DO NOTHING;
      IF FOUND THEN
        v_queued := v_queued + 1;
      END IF;
    EXCEPTION
      WHEN foreign_key_violation THEN
        NULL; -- notification or membership removed meanwhile
    END;
  END LOOP;
  RETURN QUERY SELECT v_checked, v_queued;
END $$;

-- Claim up to p_limit due e-mails (2-minute lease, clock_timestamp() after the lock, SKIP LOCKED).
-- First, leases that ran out: the e-mail MAY have been sent, so it becomes 'unknown'
-- (lease_expired) - never resent, never failed. Then each due e-mail is re-checked: allowed kind,
-- active member of an active organization, preference still on, notification still unread;
-- otherwise it fails with a code (kind_not_allowed, recipient_inactive, email_disabled,
-- notification_read) - those are definite: nothing was sent.
-- Returns the address for the e-mail adapter in the API Lambda only - never to n8n, never logged.
CREATE FUNCTION app.automation_claim_emails(p_limit integer)
  RETURNS TABLE (email_id uuid, claim_token uuid, attempt smallint, organization_slug text,
                 recipient_email text, notification_kind text, template text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s'
  AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 25);
  v_token uuid;
  v_attempts smallint;
  v_code text;
  r record;
BEGIN
  FOR r IN
    SELECT e.id FROM public.email_deliveries e
     WHERE e.status = 'sending' AND e.lease_expires_at <= clock_timestamp()
     ORDER BY e.lease_expires_at
     LIMIT 100
       FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.email_deliveries e
       SET status = 'unknown', claim_token = NULL, lease_expires_at = NULL,
           completed_at = clock_timestamp(), last_error_code = 'lease_expired',
           updated_at = clock_timestamp()
     WHERE e.id = r.id AND e.status = 'sending' AND e.lease_expires_at <= clock_timestamp();
  END LOOP;

  FOR r IN
    SELECT e.id, e.notification_kind AS kind, e.template, o.slug::text AS slug,
           u.email::text AS email,
           CASE WHEN NOT app.email_notification_kind_allowed(e.notification_kind)
                  THEN 'kind_not_allowed'
                WHEN m.status <> 'active' OR o.status <> 'active' THEN 'recipient_inactive'
                WHEN p.reminder_emails IS DISTINCT FROM true THEN 'email_disabled'
                WHEN n.read_at IS NOT NULL THEN 'notification_read'
           END AS refusal
      FROM public.email_deliveries e
      JOIN public.notifications n
        ON n.organization_id = e.organization_id AND n.id = e.notification_id
      JOIN public.organizations o ON o.id = e.organization_id
      JOIN public.memberships m ON m.organization_id = e.organization_id AND m.user_id = e.user_id
      JOIN public.users u ON u.id = e.user_id
      LEFT JOIN public.email_preferences p
        ON p.organization_id = e.organization_id AND p.user_id = e.user_id
     WHERE e.status IN ('pending', 'retrying') AND e.next_attempt_at <= clock_timestamp()
     ORDER BY e.next_attempt_at, e.created_at
     LIMIT v_limit
       FOR UPDATE OF e SKIP LOCKED
  LOOP
    SELECT e.attempts INTO v_attempts FROM public.email_deliveries e
     WHERE e.id = r.id AND e.status IN ('pending', 'retrying')
       AND e.next_attempt_at <= clock_timestamp();
    CONTINUE WHEN NOT FOUND;
    IF r.refusal IS NOT NULL THEN
      UPDATE public.email_deliveries e
         SET status = 'failed', completed_at = clock_timestamp(), last_error_code = r.refusal,
             updated_at = clock_timestamp()
       WHERE e.id = r.id;
      CONTINUE;
    END IF;
    v_token := gen_random_uuid();
    UPDATE public.email_deliveries e
       SET status = 'sending', claim_token = v_token,
           lease_expires_at = clock_timestamp() + interval '2 minutes',
           attempts = e.attempts + 1, last_attempt_started_at = clock_timestamp(),
           updated_at = clock_timestamp()
     WHERE e.id = r.id;
    email_id := r.id; claim_token := v_token; attempt := (v_attempts + 1)::smallint;
    organization_slug := r.slug; recipient_email := r.email; notification_kind := r.kind;
    template := r.template;
    RETURN NEXT;
  END LOOP;
END $$;

-- Result of ONE send attempt, for the CURRENT claim only (same token, still 'sending').
--   sent       + provider message id                       -> sent
--   permanent  provider REFUSED it (e.g. address rejected)  -> failed
--   retryable  provider definitely did NOT accept it
--              (throttled, refused before acceptance, ...)  -> retry 1m, 5m, 30m, 2h; dead
--                                                             letter after the last attempt
--   unknown    the adapter cannot tell (timeout after the
--              request was sent, connection lost, ...)     -> unknown (final, never resent)
-- The adapter must use 'retryable' ONLY when the provider's answer proves the e-mail was not
-- accepted; when in doubt it reports 'unknown'.
-- Lease ran out before the result arrived (checked with clock_timestamp() AFTER the row lock):
-- 'sent' and 'retryable' are NOT accepted; the row becomes 'unknown' (lease_expired), exactly as
-- the claim sweep would make it - final, never resent. 'permanent' (provider refused: nothing
-- was sent) and 'unknown' are recorded as usual.
CREATE FUNCTION app.automation_record_email_result(p_email_id uuid, p_claim_token uuid,
                                                   p_outcome text, p_error_code text,
                                                   p_provider_message_id text)
  RETURNS TABLE (email_status text, next_attempt_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
DECLARE
  v_e public.email_deliveries;
  v_status public.email_delivery_status;
  v_code text;
  v_next timestamptz;
BEGIN
  SELECT * INTO v_e FROM public.email_deliveries e
   WHERE e.id = p_email_id AND e.status = 'sending' AND e.claim_token = p_claim_token
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim_lost' USING ERRCODE = 'P0002';
  END IF;
  v_code := CASE WHEN p_error_code ~ '^[a-z][a-z0-9_]{0,63}$' THEN p_error_code
                 ELSE 'provider_error' END;
  IF p_outcome IN ('sent', 'retryable') AND v_e.lease_expires_at <= clock_timestamp() THEN
    v_status := 'unknown'; v_code := 'lease_expired';
  ELSIF p_outcome = 'sent' THEN
    IF p_provider_message_id IS NULL THEN
      RAISE EXCEPTION 'A provider message id is needed' USING ERRCODE = '22023';
    END IF;
    v_status := 'sent'; v_code := NULL;
  ELSIF p_outcome = 'permanent' THEN
    v_status := 'failed';
  ELSIF p_outcome = 'retryable' THEN
    IF v_e.attempts >= v_e.max_attempts THEN
      v_status := 'dead_lettered';
    ELSE
      v_status := 'retrying';
      v_next := clock_timestamp() + (ARRAY[interval '1 minute', interval '5 minutes',
                                           interval '30 minutes', interval '2 hours'])
                                    [least(v_e.attempts, 4)];
    END IF;
  ELSIF p_outcome = 'unknown' THEN
    v_status := 'unknown'; v_code := 'result_unknown';
  ELSE
    RAISE EXCEPTION 'Unknown outcome' USING ERRCODE = '22023';
  END IF;
  UPDATE public.email_deliveries e
     SET status = v_status, claim_token = NULL, lease_expires_at = NULL,
         completed_at = CASE WHEN v_status = 'retrying' THEN NULL ELSE clock_timestamp() END,
         next_attempt_at = coalesce(v_next, e.next_attempt_at),
         provider_message_id = CASE WHEN v_status = 'sent' THEN p_provider_message_id END,
         last_error_code = v_code, updated_at = clock_timestamp()
   WHERE e.id = v_e.id;
  email_status := v_status::text; next_attempt_at := v_next;
  RETURN NEXT;
END $$;

-- ---- retention (decision E7 / D6 style). Returns counts.
--   deliveries still waiting 72 hours after they were queued (B8: queued_at, so a replay gets
--   a fresh 72 hours and created_at keeps the original time)   -> failed 'expired'
--   e-mails still waiting after 24 hours                          -> failed 'expired'
--   events (+ their deliveries and attempts) > 90 days            -> deleted, none in flight
--   e-mail deliveries > 90 days, job runs > 90 days               -> deleted
--   schedule runs > 400 days                                      -> deleted
CREATE FUNCTION app.automation_retention_cleanup(p_batch_size integer)
  RETURNS TABLE (expired_deliveries integer, deleted_events integer, deleted_job_runs integer,
                 deleted_schedule_runs integer, expired_emails integer, deleted_emails integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  SET lock_timeout = '2s'
  AS $$
#variable_conflict use_column
DECLARE
  v_batch integer;
  v1 integer; v2 integer; v3 integer; v4 integer; v5 integer; v6 integer;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 5000 THEN
    RAISE EXCEPTION 'Batch size must be between 1 and 5000' USING ERRCODE = '22023';
  END IF;
  v_batch := p_batch_size;
  UPDATE public.webhook_deliveries d
     SET status = 'failed', completed_at = now(), last_error_code = 'expired', updated_at = now()
   WHERE d.id IN (SELECT x.id FROM public.webhook_deliveries x
                   WHERE x.status IN ('pending', 'retrying')
                     AND x.queued_at < now() - interval '72 hours'
                   ORDER BY x.queued_at LIMIT v_batch FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v1 = ROW_COUNT;
  DELETE FROM public.outgoing_events ev
   WHERE ev.id IN (SELECT x.id FROM public.outgoing_events x
                    WHERE x.occurred_at < now() - interval '90 days'
                      AND NOT EXISTS (SELECT 1 FROM public.webhook_deliveries d
                                       WHERE d.organization_id = x.organization_id
                                         AND d.event_id = x.id
                                         AND d.status IN ('pending', 'retrying', 'sending'))
                    ORDER BY x.occurred_at LIMIT v_batch FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v2 = ROW_COUNT;
  DELETE FROM public.automation_job_runs r
   WHERE r.id IN (SELECT x.id FROM public.automation_job_runs x
                   WHERE x.started_at < now() - interval '90 days' AND x.status <> 'running'
                   ORDER BY x.started_at LIMIT v_batch);
  GET DIAGNOSTICS v3 = ROW_COUNT;
  DELETE FROM public.report_schedule_runs u
   WHERE u.id IN (SELECT x.id FROM public.report_schedule_runs x
                   WHERE x.created_at < now() - interval '400 days'
                   ORDER BY x.created_at LIMIT v_batch);
  GET DIAGNOSTICS v4 = ROW_COUNT;
  UPDATE public.email_deliveries e
     SET status = 'failed', completed_at = now(), last_error_code = 'expired', updated_at = now()
   WHERE e.id IN (SELECT x.id FROM public.email_deliveries x
                   WHERE x.status IN ('pending', 'retrying')
                     AND x.created_at < now() - interval '24 hours'
                   ORDER BY x.created_at LIMIT v_batch FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v5 = ROW_COUNT;
  DELETE FROM public.email_deliveries e
   WHERE e.id IN (SELECT x.id FROM public.email_deliveries x
                   WHERE x.created_at < now() - interval '90 days'
                     AND x.status IN ('sent', 'failed', 'dead_lettered', 'unknown')
                   ORDER BY x.created_at LIMIT v_batch FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v6 = ROW_COUNT;
  RETURN QUERY SELECT v1, v2, v3, v4, v5, v6;
END $$;

-- ============================================================== G. Web functions
-- Callers: credentialtrack_app with a session (organization + user). Same checks as the Stage 13
-- integration admin functions (owner/admin of the CURRENT organization).

-- At most 5 endpoints per integration and 10 per organization. The URL is checked again by the
-- app (DNS must not resolve to a private, loopback, link-local or AWS-internal address).
CREATE FUNCTION app.webhook_endpoint_create(p_org_id uuid, p_integration_id uuid, p_url text,
                                            p_event_types text[]) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_role public.member_role := app.integration_admin_check(p_org_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, p_integration_id);
  v_id uuid;
BEGIN
  IF v_i.status <> 'active' THEN
    RAISE EXCEPTION 'Only active integrations can get webhook endpoints' USING ERRCODE = '23514';
  END IF;
  PERFORM app.webhook_check_event_types(v_i, p_event_types);
  IF (SELECT count(*) FROM public.webhook_endpoints w
       WHERE w.organization_id = p_org_id AND w.integration_id = p_integration_id) >= 5
     OR (SELECT count(*) FROM public.webhook_endpoints w
          WHERE w.organization_id = p_org_id) >= 10 THEN
    RAISE EXCEPTION 'Too many webhook endpoints' USING ERRCODE = '53400';
  END IF;
  INSERT INTO public.webhook_endpoints (organization_id, integration_id, url, event_types,
                                        created_by_user_id)
  VALUES (p_org_id, p_integration_id, p_url, p_event_types, app.current_user_id())
  RETURNING id INTO v_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'webhook.endpoint_created', 'webhook_endpoint',
          v_id::text, jsonb_build_object('integrationId', p_integration_id,
                                         'events', to_jsonb(p_event_types)));
  RETURN v_id;
END $$;

CREATE FUNCTION app.webhook_endpoint_update(p_org_id uuid, p_endpoint_id uuid, p_url text,
                                            p_event_types text[]) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_w public.webhook_endpoints := app.webhook_endpoint_lock_for_admin(p_org_id, p_endpoint_id);
  v_i public.integrations := app.integration_lock_for_admin(p_org_id, v_w.integration_id);
  v_url_changed boolean := v_w.url IS DISTINCT FROM p_url;
  v_cancelled integer := 0;
BEGIN
  PERFORM app.webhook_check_event_types(v_i, p_event_types);
  UPDATE public.webhook_endpoints w SET url = p_url, event_types = p_event_types
   WHERE w.organization_id = p_org_id AND w.id = p_endpoint_id;
  -- B7: deliveries queued for the OLD address are never sent to the new one. They fail with
  -- 'endpoint_changed'; an admin may send them again on purpose (webhook_delivery_replay).
  -- A delivery being sent right now ('sending') goes to the address it was signed for.
  IF v_url_changed THEN
    UPDATE public.webhook_deliveries d
       SET status = 'failed', completed_at = now(), last_error_code = 'endpoint_changed',
           updated_at = now()
     WHERE d.organization_id = p_org_id AND d.endpoint_id = p_endpoint_id
       AND d.status IN ('pending', 'retrying');
    GET DIAGNOSTICS v_cancelled = ROW_COUNT;
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'webhook.endpoint_updated', 'webhook_endpoint',
          p_endpoint_id::text,
          jsonb_build_object('urlChanged', v_url_changed, 'cancelledDeliveries', v_cancelled,
                             'events', to_jsonb(p_event_types)));
END $$;

-- Disable (by an admin) or enable. Enabling resets the failure count; waiting deliveries resume.
CREATE FUNCTION app.webhook_endpoint_set_active(p_org_id uuid, p_endpoint_id uuid,
                                                p_active boolean) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_w public.webhook_endpoints := app.webhook_endpoint_lock_for_admin(p_org_id, p_endpoint_id);
BEGIN
  IF p_active IS NULL THEN
    RAISE EXCEPTION 'Missing value' USING ERRCODE = '22023';
  END IF;
  IF p_active AND v_w.status = 'disabled' THEN
    UPDATE public.webhook_endpoints w
       SET status = 'active', disabled_at = NULL, disabled_reason = NULL,
           consecutive_failures = 0
     WHERE w.organization_id = p_org_id AND w.id = p_endpoint_id;
  ELSIF NOT p_active AND v_w.status = 'active' THEN
    UPDATE public.webhook_endpoints w
       SET status = 'disabled', disabled_at = now(), disabled_reason = 'by_admin'
     WHERE w.organization_id = p_org_id AND w.id = p_endpoint_id;
  ELSE
    RETURN;
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(),
          CASE WHEN p_active THEN 'webhook.endpoint_enabled' ELSE 'webhook.endpoint_disabled' END,
          'webhook_endpoint', p_endpoint_id::text, jsonb_build_object('reason', 'by_admin'));
END $$;

-- Signing secrets: the app generates the secret, shows it ONCE and seals it with KMS
-- (purpose 'outgoing-webhook-signing-secret', context = organization, endpoint and secret ids).
-- Rotation: the previous active secret signs too for 7 days (two v1= signatures).
CREATE FUNCTION app.webhook_endpoint_secret_add(p_org_id uuid, p_endpoint_id uuid,
                                                p_secret_id uuid, p_kms_key_arn text,
                                                p_encrypted_data_key bytea, p_iv bytea,
                                                p_ciphertext bytea, p_auth_tag bytea)
  RETURNS smallint
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_w public.webhook_endpoints := app.webhook_endpoint_lock_for_admin(p_org_id, p_endpoint_id);
  v_live integer;
  v_rotated boolean;
  v_version smallint;
BEGIN
  SELECT count(*) INTO v_live FROM public.webhook_endpoint_secrets s
   WHERE s.organization_id = p_org_id AND s.endpoint_id = p_endpoint_id
     AND s.status <> 'revoked';
  IF v_live >= 2 THEN
    RAISE EXCEPTION 'Two signing secrets exist already: revoke one first' USING ERRCODE = '23514';
  END IF;
  UPDATE public.webhook_endpoint_secrets s
     SET status = 'retiring', retire_at = now() + interval '7 days'
   WHERE s.organization_id = p_org_id AND s.endpoint_id = p_endpoint_id AND s.status = 'active';
  v_rotated := FOUND;
  SELECT coalesce(max(s.version), 0) + 1 INTO v_version FROM public.webhook_endpoint_secrets s
   WHERE s.organization_id = p_org_id AND s.endpoint_id = p_endpoint_id;
  INSERT INTO public.webhook_endpoint_secrets (id, organization_id, endpoint_id, version,
         kms_key_arn, encrypted_data_key, iv, ciphertext, auth_tag, created_by_user_id)
  VALUES (p_secret_id, p_org_id, p_endpoint_id, v_version, p_kms_key_arn, p_encrypted_data_key,
          p_iv, p_ciphertext, p_auth_tag, app.current_user_id());
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(),
          CASE WHEN v_rotated THEN 'webhook.signing_secret_rotated'
               ELSE 'webhook.signing_secret_created' END,
          'webhook_endpoint', p_endpoint_id::text,
          jsonb_build_object('secretId', p_secret_id, 'version', v_version));
  RETURN v_version;
END $$;

CREATE FUNCTION app.webhook_endpoint_secret_revoke(p_org_id uuid, p_endpoint_id uuid,
                                                   p_secret_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_w public.webhook_endpoints := app.webhook_endpoint_lock_for_admin(p_org_id, p_endpoint_id);
BEGIN
  UPDATE public.webhook_endpoint_secrets s
     SET status = 'revoked', revoked_at = now(), retire_at = NULL, kms_key_arn = NULL,
         encrypted_data_key = NULL, iv = NULL, ciphertext = NULL, auth_tag = NULL
   WHERE s.organization_id = p_org_id AND s.endpoint_id = p_endpoint_id AND s.id = p_secret_id
     AND s.status <> 'revoked';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Signing secret not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'webhook.signing_secret_revoked', 'webhook_endpoint',
          p_endpoint_id::text, jsonb_build_object('secretId', p_secret_id));
END $$;

-- Version and status only - never key material.
CREATE FUNCTION app.webhook_endpoint_secret_list(p_org_id uuid, p_endpoint_id uuid)
  RETURNS TABLE (secret_id uuid, version smallint, status text, created_at timestamptz,
                 retire_at timestamptz, revoked_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
#variable_conflict use_column
BEGIN
  PERFORM app.integration_admin_check(p_org_id);
  RETURN QUERY
    SELECT s.id, s.version, s.status, s.created_at, s.retire_at, s.revoked_at
      FROM public.webhook_endpoint_secrets s
     WHERE s.organization_id = p_org_id AND s.endpoint_id = p_endpoint_id
     ORDER BY s.version DESC;
END $$;

-- Test delivery to ONE endpoint (at most 5 per endpoint per hour). Needs a signing secret.
CREATE FUNCTION app.webhook_endpoint_send_ping(p_org_id uuid, p_endpoint_id uuid)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_w public.webhook_endpoints := app.webhook_endpoint_lock_for_admin(p_org_id, p_endpoint_id);
BEGIN
  IF v_w.status <> 'active' OR NOT ('webhook.ping' = ANY (v_w.event_types)) THEN
    RAISE EXCEPTION 'The endpoint must be active and listen for webhook.ping'
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.webhook_endpoint_secrets s
                  WHERE s.organization_id = p_org_id AND s.endpoint_id = p_endpoint_id
                    AND s.status = 'active') THEN
    RAISE EXCEPTION 'Create a signing secret first' USING ERRCODE = '23514';
  END IF;
  IF (SELECT count(*) FROM public.webhook_deliveries d
        JOIN public.outgoing_events ev
          ON ev.organization_id = d.organization_id AND ev.id = d.event_id
       WHERE d.organization_id = p_org_id AND d.endpoint_id = p_endpoint_id
         AND ev.event_type = 'webhook.ping' AND d.created_at > now() - interval '1 hour') >= 5 THEN
    RAISE EXCEPTION 'Too many test deliveries: try again later' USING ERRCODE = '53400';
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'webhook.ping_requested', 'webhook_endpoint',
          p_endpoint_id::text, '{}'::jsonb);
  RETURN app.outgoing_event_emit(p_org_id, 'webhook.ping', 'webhook.ping:' || gen_random_uuid(),
                                 jsonb_build_object('endpointId', p_endpoint_id), p_endpoint_id);
END $$;

-- Send a failed or dead-lettered delivery again (at most 5 times), same delivery id, to the
-- endpoint's CURRENT address. B8: created_at keeps the original time; queued_at restarts the
-- 72-hour waiting limit.
CREATE FUNCTION app.webhook_delivery_replay(p_org_id uuid, p_delivery_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_d public.webhook_deliveries;
BEGIN
  PERFORM app.integration_admin_check(p_org_id);
  SELECT * INTO v_d FROM public.webhook_deliveries d
   WHERE d.organization_id = p_org_id AND d.id = p_delivery_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_d.status NOT IN ('failed', 'dead_lettered') THEN
    RAISE EXCEPTION 'Only failed deliveries can be sent again' USING ERRCODE = '23514';
  END IF;
  IF v_d.replay_count >= 5 THEN
    RAISE EXCEPTION 'This delivery was sent again too often' USING ERRCODE = '23514';
  END IF;
  UPDATE public.webhook_deliveries d
     SET status = 'pending', attempts = 0, replay_count = d.replay_count + 1,
         next_attempt_at = now(), completed_at = NULL, queued_at = now(), updated_at = now()
   WHERE d.organization_id = p_org_id AND d.id = p_delivery_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'webhook.delivery_replayed', 'webhook_delivery',
          p_delivery_id::text, jsonb_build_object('replay', v_d.replay_count + 1));
END $$;

-- ---- e-mail preference (web, decision E2). The caller changes only their OWN preference in the
-- current organization, for any role. Turning it off also stops e-mails already queued (the
-- claim re-checks it). In-app notifications are not affected either way.
CREATE FUNCTION app.set_email_preference(p_org_id uuid, p_reminder_emails boolean) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id() OR v_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.memberships m
                     WHERE m.organization_id = p_org_id AND m.user_id = v_user
                       AND m.status = 'active') THEN
    RAISE EXCEPTION 'You cannot change this preference' USING ERRCODE = '42501';
  END IF;
  IF p_reminder_emails IS NULL THEN
    RAISE EXCEPTION 'Missing value' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.email_preferences (organization_id, user_id, reminder_emails)
  VALUES (p_org_id, v_user, p_reminder_emails)
  ON CONFLICT (organization_id, user_id) DO UPDATE SET reminder_emails = EXCLUDED.reminder_emails;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'email.preference_changed', 'user', v_user::text,
          jsonb_build_object('reminderEmails', p_reminder_emails));
END $$;

-- ---- scheduled reports (web). Owner = the caller; at most 5 per person, 25 per organization.
CREATE FUNCTION app.report_schedule_create(p_org_id uuid,
                                           p_report_type public.report_export_type,
                                           p_format public.report_export_format,
                                           p_parameters jsonb,
                                           p_frequency public.report_schedule_frequency,
                                           p_run_day smallint) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_id uuid;
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id() OR v_user IS NULL
     OR NOT app.report_export_requester_allowed(p_org_id, v_user, 'organization') THEN
    RAISE EXCEPTION 'You cannot schedule reports' USING ERRCODE = '42501';
  END IF;
  PERFORM app.report_schedule_check_parameters(p_parameters);
  PERFORM app.lock_report_exports(p_org_id);
  IF (SELECT count(*) FROM public.report_schedules s
       WHERE s.organization_id = p_org_id AND s.owner_user_id = v_user) >= 5
     OR (SELECT count(*) FROM public.report_schedules s
          WHERE s.organization_id = p_org_id) >= 25 THEN
    RAISE EXCEPTION 'Too many scheduled reports' USING ERRCODE = '53400';
  END IF;
  INSERT INTO public.report_schedules (organization_id, owner_user_id, report_type, format,
                                       parameters, frequency, run_day, next_run_on)
  VALUES (p_org_id, v_user, p_report_type, p_format, p_parameters, p_frequency, p_run_day,
          app.report_schedule_next_run(p_frequency, p_run_day,
                                       (now() AT TIME ZONE 'UTC')::date))
  RETURNING id INTO v_id;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'report.schedule_created', 'report_schedule', v_id::text,
          jsonb_build_object('report', p_report_type, 'format', p_format,
                             'frequency', p_frequency, 'runDay', p_run_day,
                             'filters', app.report_export_safe_filters(p_parameters)));
  RETURN v_id;
END $$;

-- Pause / resume / delete. The owner (while still allowed to export) or an owner/admin of the
-- organization. Resume needs the schedule's owner to be allowed again.
CREATE FUNCTION app.report_schedule_change(p_org_id uuid, p_schedule_id uuid, p_action text)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_s public.report_schedules;
BEGIN
  IF p_org_id IS NULL OR p_org_id IS DISTINCT FROM app.current_org_id() OR v_user IS NULL THEN
    RAISE EXCEPTION 'You cannot change this schedule' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_s FROM public.report_schedules s
   WHERE s.organization_id = p_org_id AND s.id = p_schedule_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Schedule not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT ((v_s.owner_user_id = v_user
           AND app.report_export_requester_allowed(p_org_id, v_user, 'organization'))
          OR app.has_org_role(p_org_id, ARRAY['owner', 'admin']::public.member_role[])) THEN
    RAISE EXCEPTION 'You cannot change this schedule' USING ERRCODE = '42501';
  END IF;
  IF p_action = 'pause' THEN
    UPDATE public.report_schedules s SET status = 'paused', paused_reason = 'by_user'
     WHERE s.id = v_s.id AND s.status = 'active';
  ELSIF p_action = 'resume' THEN
    IF NOT app.report_export_requester_allowed(p_org_id, v_s.owner_user_id, 'organization') THEN
      RAISE EXCEPTION 'The owner of this schedule can no longer export reports'
        USING ERRCODE = '23514';
    END IF;
    UPDATE public.report_schedules s
       SET status = 'active', paused_reason = NULL,
           next_run_on = app.report_schedule_next_run(s.frequency, s.run_day,
                                                      (now() AT TIME ZONE 'UTC')::date)
     WHERE s.id = v_s.id AND s.status = 'paused';
  ELSIF p_action = 'delete' THEN
    DELETE FROM public.report_schedules s WHERE s.id = v_s.id;
  ELSE
    RAISE EXCEPTION 'Unknown action' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type,
                                   target_id, details)
  VALUES (p_org_id, v_user, 'report.schedule_' || p_action || 'd', 'report_schedule',
          p_schedule_id::text, '{}'::jsonb);
END $$;

RESET ROLE;

-- ============================================================== H. Grants, triggers
REVOKE ALL ON FUNCTION app.webhook_event_scope(text),
  app.email_notification_kind_allowed(text),
  app.set_email_preference(uuid, boolean),
  app.report_schedule_next_run(public.report_schedule_frequency, smallint, date),
  app.report_schedule_request_hash(uuid, uuid, public.report_export_type,
                                   public.report_export_format, jsonb),
  app.report_schedule_check_parameters(jsonb),
  app.webhook_endpoint_lock_for_admin(uuid, uuid),
  app.webhook_endpoint_count_failure(uuid, uuid, boolean),
  app.webhook_check_event_types(public.integrations, text[]),
  app.outgoing_event_emit(uuid, text, text, jsonb, uuid),
  app.certificates_outgoing_events(),
  app.enrollments_outgoing_events(),
  app.automation_job_begin(text, text),
  app.automation_job_finish(uuid, integer, boolean, jsonb, text),
  app.automation_record_workflow_error(text, text),
  app.automation_create_overdue_notices(integer),
  app.automation_queue_scheduled_reports(integer),
  app.automation_notify_scheduled_reports(integer),
  app.automation_emit_time_events(integer),
  app.automation_claim_deliveries(integer),
  app.automation_delivery_secrets(uuid, uuid),
  app.automation_record_delivery_result(uuid, uuid, integer, text, integer),
  app.automation_queue_notification_emails(integer),
  app.automation_claim_emails(integer),
  app.automation_record_email_result(uuid, uuid, text, text, text),
  app.automation_retention_cleanup(integer),
  app.webhook_endpoint_create(uuid, uuid, text, text[]),
  app.webhook_endpoint_update(uuid, uuid, text, text[]),
  app.webhook_endpoint_set_active(uuid, uuid, boolean),
  app.webhook_endpoint_secret_add(uuid, uuid, uuid, text, bytea, bytea, bytea, bytea),
  app.webhook_endpoint_secret_revoke(uuid, uuid, uuid),
  app.webhook_endpoint_secret_list(uuid, uuid),
  app.webhook_endpoint_send_ping(uuid, uuid),
  app.webhook_delivery_replay(uuid, uuid),
  app.report_schedule_create(uuid, public.report_export_type, public.report_export_format, jsonb,
                             public.report_schedule_frequency, smallint),
  app.report_schedule_change(uuid, uuid, text)
  FROM PUBLIC;

-- Automation role: its own functions, plus the two existing batch jobs n8n now schedules (E4).
GRANT EXECUTE ON FUNCTION app.automation_job_begin(text, text),
  app.automation_job_finish(uuid, integer, boolean, jsonb, text),
  app.automation_record_workflow_error(text, text),
  app.automation_create_overdue_notices(integer),
  app.automation_queue_scheduled_reports(integer),
  app.automation_notify_scheduled_reports(integer),
  app.automation_emit_time_events(integer),
  app.automation_claim_deliveries(integer),
  app.automation_delivery_secrets(uuid, uuid),
  app.automation_record_delivery_result(uuid, uuid, integer, text, integer),
  app.automation_queue_notification_emails(integer),
  app.automation_claim_emails(integer),
  app.automation_record_email_result(uuid, uuid, text, text, text),
  app.automation_retention_cleanup(integer),
  app.create_due_reminders(integer),
  app.flag_certificate_expiry(integer)
  TO credentialtrack_automation;

-- Web app.
GRANT EXECUTE ON FUNCTION app.webhook_endpoint_create(uuid, uuid, text, text[]),
  app.webhook_endpoint_update(uuid, uuid, text, text[]),
  app.webhook_endpoint_set_active(uuid, uuid, boolean),
  app.webhook_endpoint_secret_add(uuid, uuid, uuid, text, bytea, bytea, bytea, bytea),
  app.webhook_endpoint_secret_revoke(uuid, uuid, uuid),
  app.webhook_endpoint_secret_list(uuid, uuid),
  app.webhook_endpoint_send_ping(uuid, uuid),
  app.webhook_delivery_replay(uuid, uuid),
  app.report_schedule_create(uuid, public.report_export_type, public.report_export_format, jsonb,
                             public.report_schedule_frequency, smallint),
  app.report_schedule_change(uuid, uuid, text),
  app.set_email_preference(uuid, boolean)
  TO credentialtrack_app;

-- Trigger functions: only the migration owner creates the triggers (as 0036/0043).
GRANT EXECUTE ON FUNCTION app.certificates_outgoing_events(),
  app.enrollments_outgoing_events() TO credentialtrack_owner;

CREATE TRIGGER certificates_outgoing_events AFTER INSERT OR UPDATE OF status
  ON public.certificates FOR EACH ROW EXECUTE FUNCTION app.certificates_outgoing_events();
CREATE TRIGGER enrollments_outgoing_events AFTER INSERT OR UPDATE OF status
  ON public.enrollments FOR EACH ROW EXECUTE FUNCTION app.enrollments_outgoing_events();
