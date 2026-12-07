# Stage 12.10 — AWS Infrastructure (CDK Synthesis Only): Design

Status: **design for approval.** No infrastructure code, application code, package or migration
has been changed. Nothing is deployed. No AWS account, AWS API or production database is used in
this stage: `cdk synth` only reads local code and writes `infra/cdk.out/` on this machine.

Approvals needed before implementation: the AWS SDK packages (§3) and decisions Q1–Q7 (§16).

---

## 1. What exists today (verified in code)

| Area                     | Current state                                                                                                                                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CDK app (`infra/`)       | Two stacks: `CredentialTrack-Auth-<stage>` (Cognito) and `CredentialTrack-App-<stage>` (VPC with public + isolated subnets and **no NAT gateway**, RDS PostgreSQL 17, ECR, ECS Fargate web + migrate tasks, ALB, CloudFront). CDK 2.x, `tsx`, `esbuild` already installed in `infra/`. No infrastructure tests. |
| File storage (Stage 9.3) | `FileStorage` with local and S3 drivers. S3 driver talks to AWS only through the `S3Operations` interface; **the real adapter is not written because `@aws-sdk/*` is not installed**. `config.ts` therefore reports S3 mode "unavailable".                                                                      |
| Downloads in S3 mode     | CloudFront **signed URLs** (canned policy, Node `crypto`, `src/server/storage/cloudfront.ts`) to a **private** bucket — needs a CloudFront distribution with a trusted key group (Stage 9.8, not built).                                                                                                        |
| Object names             | `<area>/<sha256 of area+key>`; areas `incoming`, `files` (+ `verifying/` snapshots). **Exports are stored in `files/`, mixed with learning materials and certificate PDFs.**                                                                                                                                    |
| Export worker Lambda     | `src/lambda/report-export-worker.ts`: `handler` (jobs) + `cleanupHandler` (retention). Registers **no builders** and **no storage** yet (throws "not configured"). The local CLI uses `EXPORT_BUILDERS` + `resolveFileStorage` and runs with `--conditions=react-server` and `@/` path hooks.                   |
| What builders touch      | Database as the requester (app role, RLS). Storage: write the export file; **evidence packs read certificate PDFs from `files/` and may generate and store a missing one**.                                                                                                                                     |
| Retention                | Exports expire 7 days after completion (`retentionDays: 7`, enforced in the database). Clean-up deletes the exact file.                                                                                                                                                                                         |
| Other Lambdas            | `file-processor.ts` (9.7, S3 `verifying/` trigger, no database) and `certificate-expiry.ts` (11.8, database) — written and tested, never deployed.                                                                                                                                                              |
| Database TLS             | App and migrator use `sslmode=verify-full` with the RDS CA bundle baked into the Docker image.                                                                                                                                                                                                                  |

## 2. Review of the deferred Stage 9.8 infrastructure

Stage 9.8 planned: private S3 bucket (encryption, versioning, public-access block), private
CloudFront with Origin Access Control and signed URLs, signing key in Secrets Manager,
least-privilege IAM, the file-processing Lambda with the S3 `verifying/` trigger, CDK synth.

| 9.8 item                                        | Needed for exports?                 | Proposal                                 |
| ----------------------------------------------- | ----------------------------------- | ---------------------------------------- |
| Private S3 bucket                               | **yes** (files live there)          | build                                    |
| CloudFront files distribution + OAC + key group | **yes** (download links)            | build                                    |
| Signing private key in Secrets Manager          | **yes** (the web app signs links)   | build (value set manually before deploy) |
| Web task role with S3 permissions + env vars    | **yes** (sync CSV, downloads)       | build                                    |
| Bucket CORS for browser uploads                 | no (materials uploads)              | Q1                                       |
| File-processor Lambda + `verifying/` trigger    | no (materials verification)         | Q1                                       |
| Certificate-expiry Lambda + daily schedule      | no (needs the job-role decision D5) | **defer** (unchanged)                    |

Without the bucket, the files distribution and the signing key, an export can be built but never
downloaded in AWS. So 12.10 must include the 9.8 storage foundation; Q1 decides whether the
materials pieces come too.

## 3. Packages requiring approval

Installed in the **root** `package.json` (the app and the Lambda bundles), latest `3.x` at install
time, pinned by `package-lock.json`. Nothing is installed in `infra/` (CDK is already there).

| Package                           | Why                                                                                          | Needed when                          |
| --------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------ |
| `@aws-sdk/client-s3`              | The real `S3Operations` adapter (head, get range, put, copy, delete, tags) — app and Lambdas | always                               |
| `@aws-sdk/s3-presigned-post`      | Browser upload forms (materials)                                                             | always (S3 mode needs it at startup) |
| `@aws-sdk/client-secrets-manager` | The worker Lambda reads the database password at cold start                                  | only if Q3 = A                       |

No other packages. Not requested: `@aws-sdk/client-lambda` (no "start the worker now" call, see
§7), `@aws-sdk/rds-signer` (only for Q3 = C).

## 4. Target architecture

```
Browser ──HTTPS──► CloudFront (app) ──► ALB ──► ECS web (Next.js) ──TLS──► RDS (isolated subnets)
   │                                              │  task role: S3 limited to the areas it uses
   │                                              │  signs download links (CloudFront key, secret)
   └──HTTPS──► CloudFront (files, signed URLs only) ──OAC──► S3 bucket (private)
                                                               ▲  ▲
                    S3 gateway endpoint (free) ────────────────┘  │
                         ▲                                        │
EventBridge ──1 min──► Export worker Lambda (isolated subnets) ───┘──TLS──► RDS
EventBridge ──1 hour─► Export clean-up Lambda (isolated subnets)
```

All new resources are added to `CredentialTrack-App-<stage>` as two small constructs
(`infra/lib/file-storage.ts`, `infra/lib/export-worker.ts`): the Lambdas need the VPC and database
security group that live there, and a separate stack would add cross-stack exports that are hard to
change later.

## 5. S3 bucket

- Name generated by CloudFormation (no global name clash); passed to the app as an env var.
- `BlockPublicAccess.BLOCK_ALL`; object ownership `BUCKET_OWNER_ENFORCED` (no ACLs);
  `enforceSSL: true` (bucket policy denies non-TLS); encryption **SSE-S3** (SSE-KMS would add key
  costs and a key policy for CloudFront, with no benefit here).
- Versioning **on** (9.8 plan: recovers accidental deletes of materials).
- Removal: prod `RETAIN`; dev `DESTROY` with `autoDeleteObjects` (same idea as ECR `emptyOnDelete`).
- Only readers: CloudFront files distribution (OAC, `s3:GetObject` only, condition on that
  distribution's ARN), the web task role, the Lambdas (§9).

### 5a. Where exports live — Q2

A lifecycle rule ("automatic file expiration") selects objects by **prefix** or **tag**. Exports
currently share `files/` with materials, so a prefix rule could delete materials.

- **Option A (recommended): a new storage area `exports`** (`exports/<hash>`). Small app change:
  `STORAGE_AREAS` gains `exports`; export put / download / delete use it. Then the lifecycle rule
  is a plain prefix rule, and IAM can be scoped tighter (only the worker and web app write
  `exports/*`). Existing local-dev export files in `files/` simply expire (7 days, dev only).
- Option B: keep `files/`, tag each export at upload (`ct-kind=export`) and filter the lifecycle
  rule by prefix + tag. No new area, but tagging needs `s3:PutObjectTagging`, the rule depends on
  every writer remembering the tag, and IAM cannot separate exports from materials.

### 5b. Automatic expiration (lifecycle) — Q5

Lifecycle is a **safety net**; the database-driven clean-up stays the primary deletion (it
audits). Proposed rules:

| Rule                     | Selects             | Action                                                                                                       |
| ------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| Exports                  | `exports/` (Q2 = A) | expire current version after **9 days** (7 retention + 2 grace); delete non-current versions after **1 day** |
| Abandoned uploads        | `incoming/`         | expire after 1 day; non-current after 1 day                                                                  |
| Verification snapshots   | `verifying/`        | expire after 2 days; non-current after 1 day                                                                 |
| Materials / certificates | `files/`            | never expire current; non-current versions after **30 days**                                                 |
| Housekeeping             | whole bucket        | remove expired delete markers; abort incomplete multipart uploads after 1 day                                |

The download path already refuses expired exports and caps links at the export expiry, so the
lifecycle can never remove a file a valid link points to.

## 6. CloudFront files distribution and signing key — Q4

- New distribution, origin = bucket with **Origin Access Control**; viewer protocol HTTPS only;
  **trusted key group** required on every behaviour (no unsigned access); caching allowed per
  object (URLs are unique and short-lived); default price class, as for the app CDN.
- **Public key**: a CloudFront `PublicKey` needs the PEM at synth time. Proposed: context
  `-c filesPublicKeyFile=<path>` (a public key, safe to keep in the repo or outside it). Synth and
  tests generate a throw-away key in a temporary folder; **no private key is ever written to the
  repository**.
- **Private key**: a Secrets Manager secret `credentialtrack/<stage>/files-signing-key`, created
  by CDK **with a placeholder**; the real PEM is put in manually before the first deploy
  (documented). Injected into the web container as `FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY`.
- The Lambdas never sign links (they do not get the key).

## 7. Export worker Lambda (design)

| Item        | Proposal                                                                                                                                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code        | `NodejsFunction` (esbuild, already in `infra/`) from `src/lambda/report-export-worker.ts`; `--conditions=react-server`; `@/` paths via `tsconfig.json`; `pg-native` external; source maps on.                                                      |
| App changes | Lambda entry registers `EXPORT_BUILDERS` and an S3 export storage (bucket + `S3Operations` adapter; **no CloudFront signer** — the worker never issues links). Two functions from one bundle: `handler`, `cleanupHandler`.                         |
| Runtime     | Node.js 22.x, arm64 (cheaper), memory 1024 MB (PDF and ZIP building), timeout 5 min (the worker stops starting jobs with < 90 s left; at most 5 jobs per run).                                                                                     |
| Network     | **Isolated subnets** (no internet), own security group: outbound 5432 to the database SG, 443 to the S3 gateway endpoint prefix list (and the Secrets Manager endpoint if Q3 = A). The database SG gains one ingress rule from the worker SG.      |
| S3 access   | **S3 gateway endpoint** on the isolated (and public) route tables — free; no NAT gateway.                                                                                                                                                          |
| Database    | `DATABASE_URL` as the **application role** (builders need RLS exactly as in the app), `sslmode=verify-full`, CA bundle shipped with the function. Password: Q3.                                                                                    |
| Schedule    | EventBridge rule `rate(1 minute)` → `handler`; `rate(1 hour)` → `cleanupHandler`. Async retries 0 and maximum event age 60 s (the next tick retries; the database retries jobs). Overlapping runs are harmless (SKIP LOCKED claims, claim tokens). |
| Concurrency | No reserved concurrency (new accounts have a 10-execution limit, and reserving fails there). Each run uses one connection.                                                                                                                         |
| Logs        | Explicit log groups, 1-month retention (same as the app). JSON lines, ids/counts/codes only (existing logger).                                                                                                                                     |
| Latency     | A background export starts within about a minute. Small CSVs are still built in the request (12.5).                                                                                                                                                |

### Database password for the Lambda — Q3

The isolated subnets have no internet, so the Lambda cannot reach Secrets Manager unless we add a
VPC endpoint.

- **A (recommended): Secrets Manager interface endpoint + read the secret at cold start**
  (`@aws-sdk/client-secrets-manager`). Password never in configuration. Cost: an interface
  endpoint is billed per hour per Availability Zone — roughly US$10 per month per zone (one zone
  is enough; check current AWS pricing).
- B: CloudFormation dynamic reference: the password is copied into the Lambda's environment at
  deploy time. Free and simple, but the password is visible to anyone allowed to read the
  function configuration, and a rotation needs a redeploy.
- C: RDS IAM authentication with a dedicated worker login role. Strongest, but needs a migration
  (new role; the app role cannot simply be switched to IAM auth without breaking the web app),
  `@aws-sdk/rds-signer`, and the job-role decision D5. Too large for a synth-only stage.

## 8. Clean-up and certificate expiry

- Export clean-up Lambda: as above (hourly). It also purges download attempts (12.9). The web
  app's opportunistic clean-up (after requests, at most every 10 minutes) keeps working too.
- Certificate-expiry Lambda: **stays deferred** (needs D5, the job-role decision).

## 9. Least-privilege IAM

| Principal                  | Actions                                                                                                                        | Resources (Q2 = A)                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Web task role              | `s3:PutObject` (presigned upload forms)                                                                                        | `incoming/*`                                              |
|                            | `s3:GetObject`, `s3:GetObjectTagging`, `s3:DeleteObject`                                                                       | `incoming/*`, `verifying/*`, `files/*`, `exports/*`       |
|                            | `s3:PutObject`, `s3:PutObjectTagging` (copies, certificate PDFs, sync CSV)                                                     | `verifying/*`, `files/*`, `exports/*`                     |
|                            | `secretsmanager:GetSecretValue` (by ECS at start, existing pattern)                                                            | the files signing-key secret only                         |
| Export worker Lambda       | `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`                                                                              | `exports/*`                                               |
|                            | `s3:GetObject`, `s3:GetObjectTagging`, `s3:PutObject`, `s3:PutObjectTagging` (evidence packs read and create certificate PDFs) | `files/*`                                                 |
|                            | `secretsmanager:GetSecretValue` (Q3 = A)                                                                                       | the `db-app` secret only                                  |
| Export clean-up Lambda     | `s3:DeleteObject`                                                                                                              | `exports/*`                                               |
|                            | `secretsmanager:GetSecretValue` (Q3 = A)                                                                                       | the `db-app` secret only                                  |
| File-processor Lambda (Q1) | `s3:GetObject`, `s3:GetObjectTagging`, `s3:PutObjectTagging`                                                                   | `verifying/*`                                             |
| CloudFront (OAC)           | `s3:GetObject`                                                                                                                 | `files/*`, `exports/*`; condition: this distribution only |

No `s3:*`, no `s3:ListBucket` (a missing object then reads as 403, which the adapter treats as
"not found" — documented in the adapter), no bucket-level policy changes by any role, no
`kms:*` (SSE-S3). VPC access for Lambdas uses the AWS-managed VPC execution policy (ENI
management only). Infrastructure tests assert these statements exactly (§12).

## 10. Environment configuration

Web container (added; all **server-only**):

| Variable                              | Source                                |
| ------------------------------------- | ------------------------------------- |
| `FILE_STORAGE_DRIVER=s3`              | constant                              |
| `FILE_STORAGE_S3_BUCKET`              | bucket name (CloudFormation)          |
| `FILE_STORAGE_S3_REGION`              | stack region                          |
| `FILE_STORAGE_CLOUDFRONT_URL`         | `https://<files distribution domain>` |
| `FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID` | CloudFront public key id              |
| `FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY` | **secret** (Secrets Manager, §6)      |

Worker Lambdas: `DATABASE_URL` (no password), `DB_SECRET_ARN` (Q3 = A), `EXPORT_S3_BUCKET`,
`AWS_REGION` (set by Lambda), `NODE_OPTIONS=--enable-source-maps`. Nothing secret in plain
environment variables (unless Q3 = B).

`.env.example` and `docs/DEPLOYMENT.md` get the new variables documented.

## 11. Application code changes (all behind existing interfaces)

1. `src/server/storage/aws-s3-operations.ts` — the real `S3Operations` (SDK v3, passes
   `abortSignal`, maps "not found"/403 to `null`). `config.ts` uses it in S3 mode.
2. `src/lambda/aws-processor-s3.ts` — `ProcessorS3` adapter (Q1 = A only).
3. Q2 = A: `exports` storage area; export storage / download / clean-up use it.
4. `src/lambda/report-export-worker.ts` — real `defaultStorage()` (S3, no signer), `EXPORT_BUILDERS`,
   database password from Secrets Manager (Q3 = A) before the pool is created.
5. Unit tests for the adapters with a fake SDK client (no AWS calls).

## 12. CDK synthesis, review and tests

- `npm run synth` in `infra/` with `-c filesPublicKeyFile=<temp test key>`. No AWS credentials
  are needed (no lookups). **Never** `cdk deploy`, `cdk diff`, `cdk bootstrap` or any AWS CLI call
  in this stage.
- Review: resource list and counts before/after (the 55-resource app template today), every IAM
  statement, security groups, bucket policy, lifecycle rules, environment variables (no secrets),
  Lambda bundle size.
- **Infrastructure tests** with `aws-cdk-lib/assertions` (part of `aws-cdk-lib`, no new package),
  run by Node's built-in test runner through `tsx` (already in `infra/`): `npm test` in `infra/`.
  They assert the bucket settings, the OAC-only bucket policy, the lifecycle rules, the key group
  on the files distribution, every IAM statement (no wildcard actions, prefixes as in §9), Lambda
  subnets / security groups / schedules / timeouts, no plain-text secrets in environment variables,
  and that existing resources (database, web service) are unchanged except the documented
  additions. Tests use a stub Lambda asset so they do not need a full bundle; one test bundles for
  real to catch bundling errors.

## 13. Deployment requirements (documented, not performed)

A new section in `docs/DEPLOYMENT.md`: create the CloudFront key pair (openssl commands), put the
private key in the secret, deploy with `-c filesPublicKeyFile=...`, run migrations (0035–0039),
build and push the image with the new env, check S3 / downloads / the worker logs, costs, and how to
remove everything. **No deployment happens in Stage 12.10.**

## 14. Costs (new, approximate, ap-southeast-2)

| Item                                  | Monthly                           |
| ------------------------------------- | --------------------------------- |
| S3 storage + requests (small)         | < US$1                            |
| CloudFront files distribution         | per GB served; small              |
| Lambda (1-minute schedule, ~43k runs) | within or near the free tier      |
| S3 gateway endpoint                   | free                              |
| Secrets Manager endpoint (Q3 = A)     | about US$10 per Availability Zone |
| Secrets (one more)                    | about US$0.40                     |

## 15. Risks

- Bundling the Next.js-side builders for Lambda (`server-only`, `@/` paths, PDF libraries): checked
  by the real-bundle test; may need small import fixes.
- A 1-minute schedule wakes the database every minute (one short query). Acceptable for
  `t4g.micro`; can be relaxed to 5 minutes.
- `s3:ListBucket` not granted: missing objects read as 403 — the adapter must treat both as "not
  found" (tested).
- Nothing is verified against real AWS in this stage (D3 remains open).

## 16. Decisions needed

| #   | Question                                                                                                      | Recommendation                                   |
| --- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| P   | Approve `@aws-sdk/client-s3` and `@aws-sdk/s3-presigned-post` (+ `@aws-sdk/client-secrets-manager` if Q3 = A) | approve                                          |
| Q1  | Include the materials parts of 9.8 (bucket CORS, file-processor Lambda + `verifying/` trigger)?               | **yes** — same bucket, small, closes 9.8         |
| Q2  | Exports location: new `exports` area (A) or tag in `files/` (B)                                               | **A**                                            |
| Q3  | Lambda database password: endpoint + SDK (A), env reference (B), IAM auth (C)                                 | **A** (about US$10/month)                        |
| Q4  | CloudFront key: public key via `-c filesPublicKeyFile`, private key in a placeholder secret set manually      | **yes**                                          |
| Q5  | Lifecycle numbers in §5b (exports 9 days, non-current 1/30 days, etc.)                                        | **yes**                                          |
| Q6  | Worker schedule: every 1 minute, clean-up hourly                                                              | **yes** (or 5 minutes to save database wake-ups) |
| Q7  | Certificate-expiry Lambda stays deferred (needs D5)                                                           | **yes**                                          |

## 17. Implementation steps (after approval)

1. Install the approved packages (root only).
2. S3 adapter + config wiring + adapter tests (fake client).
3. `exports` area (Q2) + existing export/download tests.
4. Lambda entry wiring (storage, builders, secret) + tests.
5. CDK constructs: bucket + lifecycle, files distribution + key group + secret, gateway / interface
   endpoints, worker Lambdas + schedules, web task role + env, (Q1) CORS + file processor.
6. Infrastructure tests; `cdk synth`; review of the synthesized templates.
7. Regression: full test suite, typecheck, lint, formatting, migration checks, production build.
8. `docs/DEPLOYMENT.md` section and `docs/stage-12.10-implementation-report.md`.

No migration is expected (Q3 = C would need one and is not recommended).
