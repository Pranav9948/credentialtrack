# Stage 12.10 — AWS Infrastructure (CDK Synthesis Only): Implementation Report

Status: **implemented and verified locally; nothing deployed; not committed.** Waiting for review.

Approved decisions (all recommendations): packages P approved; Q1 yes (bucket CORS + file-check
Lambda); Q2 new `exports/` area; Q3 A (Secrets Manager interface endpoint); Q4 key handling as
designed; Q5 lifecycle numbers as designed; Q6 worker every 1 minute, clean-up hourly; Q7
certificate-expiry Lambda deferred.

Hard limits respected: no AWS access of any kind (no `cdk diff/deploy/bootstrap`, no AWS CLI, no
STS — synthesis runs the CDK app directly, see §6), no commit or push, no migration, no
`npm audit fix`, `saas_*` containers untouched, only the `credentialtrack_test` database used,
all earlier uncommitted Stage 12.1–12.9 work preserved.

## 1. Summary

| Brief item                               | Result                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Review deferred Stage 9.8 infrastructure | Done in the design (§2); the materials parts (CORS, file-check Lambda) are now built (Q1).         |
| Obtain AWS SDK package approval          | Approved; 3 packages installed (§2).                                                               |
| Plan S3 exports storage                  | New `exports/` storage area in app code and bucket (§3).                                           |
| Configure automatic file expiration      | 5 lifecycle rules (§4.1).                                                                          |
| Design export worker Lambda              | Built: worker (1 min) + clean-up (hourly), isolated subnets, password from Secrets Manager (§4.3). |
| Implement least-privilege IAM            | Per-area object grants, no wildcard actions, no `s3:ListBucket` (§5).                              |
| Integrate with existing S3 storage       | Real SDK adapter behind the existing `S3Operations` / `ProcessorS3` interfaces (§3).               |
| Add required environment configuration   | Web container env + secret; Lambda env without secrets (§4.4).                                     |
| Run CDK synthesis                        | Offline synthesis with stub and with real esbuild bundles (§6).                                    |
| Review synthesized infrastructure        | Resource diff against the last commit + every policy reviewed (§6).                                |
| Test infrastructure definitions          | `infra/test/stack.test.ts`, 30 tests (§7).                                                         |
| Document deployment requirements         | `docs/DEPLOYMENT.md` Part 3A, 3.5, Part 12, security notes; `.env.example` (§8).                   |
| No deployment without approval           | Nothing deployed; no AWS command run.                                                              |

## 2. Packages

Root `package.json` (application), exact versions installed `3.1185.0`, range `^3.1185.0`:

| Package                           | Used for                                                    |
| --------------------------------- | ----------------------------------------------------------- |
| `@aws-sdk/client-s3`              | real S3 adapter (web app, export worker, file-check Lambda) |
| `@aws-sdk/s3-presigned-post`      | browser upload forms (presigned POST with exact conditions) |
| `@aws-sdk/client-secrets-manager` | Lambda reads the database password at cold start (Q3 = A)   |

- The lockfile gained 28 packages: 19 `@aws-sdk/*`, 6 `@smithy/*`, 1 `@aws/*`, `bowser`, and
  their shared helpers. No package was added to `infra/`.
- `npm audit` after install: the same **2 high** findings as before this stage (`convex` → `ws`).
  Not caused by this stage; **no `npm audit fix` was run**.
- The Lambda bundler uses the `esbuild` that `tsx` already installs (in both `infra/` and the
  root). It is not a direct dependency of `infra/`; if a future `tsx` drops it, bundling would
  fall back to Docker. Noted as a follow-up (§11).

## 3. Application code changes

| File                                                                     | Change                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/server/storage/aws-s3-operations.ts` (new)                          | Real `S3Operations`: presigned POST (exact key, content type and size), `headObject` (NotFound / NoSuchKey / 403 / 404 → `null`, because there is no `s3:ListBucket`), ranged get, put with size and tags, copy, delete; every call passes the abort signal. |
| `src/server/storage/config.ts`                                           | S3 mode uses the real adapter by default (`s3Operations: null` still means "unavailable" for tests); `configureFileStorage()` lets the Lambdas install their own storage.                                                                                    |
| `src/server/storage/keys.ts`, `file-storage.ts`, `local.ts`, `s3.ts`     | New area `exports`; download links take `area: "files" \| "exports"` (default `files`). S3 storage can be built **without** a CloudFront signer (Lambdas); issuing a link then fails clearly.                                                                |
| `src/server/storage/signed-tokens.ts`, `src/app/api/files/local/[token]` | Local download tokens carry the optional `area` claim, so local dev serves exports from `exports/`.                                                                                                                                                          |
| `src/server/exports/storage.ts`, `download.ts`                           | Export files are written, checked, linked and deleted in `exports/` (certificate PDFs stay in `files/`).                                                                                                                                                     |
| `src/lambda/aws-runtime.ts` (new)                                        | Lambda start-up: reads the DB password from Secrets Manager once (`DB_SECRET_ARN` → `PGPASSWORD`), builds S3 storage from `FILE_STORAGE_S3_BUCKET` + `AWS_REGION`. Config errors are logged as name + variable name only.                                    |
| `src/lambda/report-export-worker.ts`                                     | Default handlers use the real builders and AWS runtime; if configuration fails they log and return `not-configured` without claiming any export.                                                                                                             |
| `src/lambda/aws-processor-s3.ts`, `file-processor-entry.ts` (new)        | Real `ProcessorS3` adapter and the file-check Lambda entry point.                                                                                                                                                                                            |

Existing local development is unchanged: `FILE_STORAGE_DRIVER=local` keeps working; old local
export files in `files/` are simply no longer used (dev only).

## 4. Infrastructure (`infra/`)

New constructs, all inside `CredentialTrack-App-<stage>`:
`lib/file-storage.ts`, `lib/export-worker.ts`, `lib/file-processor.ts`, `lib/lambda-code.ts`,
`lib/files-public-key.ts`; wiring in `lib/app-stack.ts` and `bin/infra.ts`.

### 4.1 Bucket

Private (`BLOCK_ALL`), `BUCKET_OWNER_ENFORCED`, SSE-S3, TLS-only (`enforceSSL`, minimum TLS 1.2),
versioned; dev `DESTROY` + auto-delete, prod `RETAIN`. CORS: `POST` from the app URL only.

| Lifecycle rule        | Prefix       | Current version                                                                  | Old versions |
| --------------------- | ------------ | -------------------------------------------------------------------------------- | ------------ |
| `exports-expire`      | `exports/`   | 9 days                                                                           | 1 day        |
| `incoming-abandoned`  | `incoming/`  | 1 day                                                                            | 1 day        |
| `verifying-snapshots` | `verifying/` | 2 days                                                                           | 1 day        |
| `files-old-versions`  | `files/`     | never                                                                            | 30 days      |
| `housekeeping`        | all          | expired delete markers removed; unfinished multipart uploads aborted after 1 day |

### 4.2 Files CloudFront

Origin Access Control to the bucket; HTTPS only; GET/HEAD; **signed URLs required** (key group
with the public key from `infra/keys/files-public-<stage>.pem` or `-c filesPublicKeyFile`);
caching disabled; an origin request policy forwarding only `response-content-disposition` and
`response-content-type`; response headers: `nosniff`, CSP `default-src 'none'; sandbox`,
`no-referrer`, HSTS, `Cache-Control: private, no-store`, CORP same-origin. The bucket policy lets
this distribution read only `files/*` and `exports/*`.

The signing **private** key: secret `credentialtrack/<stage>/files-signing-key`, created with a
random placeholder; the real PEM is put in by hand after the first deploy (DEPLOYMENT Part 3.5).
CDK refuses a key file containing `PRIVATE KEY`.

### 4.3 Lambdas

| Function        | Trigger                                | Memory / timeout | Network                              | Retries                                |
| --------------- | -------------------------------------- | ---------------- | ------------------------------------ | -------------------------------------- |
| Export worker   | EventBridge `rate(1 minute)`           | 1024 MB / 5 min  | isolated subnets, own security group | none (next tick retries), max age 60 s |
| Export clean-up | EventBridge `rate(1 hour)`             | 512 MB / 5 min   | same                                 | EventBridge 2; Lambda async 0          |
| File check      | S3 "object created" under `verifying/` | 1024 MB / 2 min  | none (no VPC needed)                 | Lambda async 2                         |

All Node.js 22, arm64, 1-month log retention (`/credentialtrack/<stage>/exportworker`,
`exportcleanup`, `file-processor`). Worker and clean-up share one bundle (`handler`,
`cleanupHandler`).

Network: the worker security group allows out only 5432 to the database security group and 443
(to the VPC endpoints — the isolated subnets have no other route); the database security group
gains one ingress rule from the worker. S3 **gateway** endpoint (free) on the isolated route
tables with a policy limited to the files bucket's objects. Secrets Manager **interface**
endpoint in **one** isolated subnet (cost), its own security group accepting 443 from the worker
only. Still no NAT gateway.

### 4.4 Environment

Web container: `FILE_STORAGE_DRIVER=s3`, `FILE_STORAGE_S3_BUCKET`, `FILE_STORAGE_S3_REGION`,
`FILE_STORAGE_CLOUDFRONT_URL`, `FILE_STORAGE_CLOUDFRONT_KEY_PAIR_ID`; secret
`FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY` (from Secrets Manager via the execution role).

Worker / clean-up: `NODE_ENV`, `NODE_OPTIONS=--enable-source-maps`, `DATABASE_URL` (app role,
**no password**, `sslmode=verify-full&sslrootcert=/var/runtime/ca-cert.pem`),
`DATABASE_POOL_MAX=1`, `DB_SECRET_ARN`, `FILE_STORAGE_S3_BUCKET`, `LOG_FORMAT=json`.
File check: `NODE_OPTIONS` only. No secret value is in any environment variable (tested).

## 5. IAM (as synthesized)

| Principal                  | Statement                         | Actions                                                             | Resources                                                        |
| -------------------------- | --------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Web task role              | `UploadForms`                     | `s3:PutObject`                                                      | `incoming/*`                                                     |
|                            | `ReadAndDeleteFiles`              | `s3:GetObject`, `s3:GetObjectTagging`, `s3:DeleteObject`            | `incoming/*`, `verifying/*`, `files/*`, `exports/*`              |
|                            | `WriteFiles`                      | `s3:PutObject`, `s3:PutObjectTagging`                               | `verifying/*`, `files/*`, `exports/*`                            |
| Web execution role         | (merged into existing)            | `secretsmanager:GetSecretValue`, `DescribeSecret`                   | + the signing-key secret                                         |
| Export worker              | `ExportFiles`                     | `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`                   | `exports/*`                                                      |
|                            | `CertificatePdfsForEvidencePacks` | `s3:GetObject`, `GetObjectTagging`, `PutObject`, `PutObjectTagging` | `files/*`                                                        |
|                            | `DatabasePassword`                | `secretsmanager:GetSecretValue`                                     | the app DB password secret only                                  |
| Export clean-up            | `DeleteExpiredExportFiles`        | `s3:DeleteObject`                                                   | `exports/*`                                                      |
|                            | `DatabasePassword`                | `secretsmanager:GetSecretValue`                                     | the app DB password secret only                                  |
| File check                 | `VerificationSnapshotsOnly`       | `s3:GetObject`, `GetObjectTagging`, `PutObjectTagging`              | `verifying/*`                                                    |
| CloudFront (bucket policy) | `CloudFrontReadsServedAreasOnly`  | `s3:GetObject`                                                      | `files/*`, `exports/*`; only this distribution (`AWS:SourceArn`) |

No `s3:*`, no `s3:ListBucket`, no KMS. CDK adds its own standard helpers (VPC execution policy for
the Lambdas, the auto-delete helper in dev, the bucket-notification helper).

## 6. Synthesis and review

- **Offline synthesis** (`infra/scripts/synth-offline.mjs`, now `npm run synth` in `infra/`):
  runs `bin/infra.ts` directly with the same context as the CDK CLI, removes AWS credential
  variables, and leaves the account unresolved. The `cdk` CLI was never run. Output went to the
  scratch folder only (not `infra/cdk.out`).
- **Stub synthesis** (`lambdaCode=stub`): OK. **Real bundle synthesis** (esbuild): OK.
  Bundles: export worker `index.js` 2.0 MB (+7.5 MB source map), file check 612 KB (+2.2 MB map).
  The bundles were loaded in plain Node with an empty environment: they export `handler` /
  `cleanupHandler`; the worker and clean-up returned `not-configured` (log names only
  `FILE_STORAGE_S3_BUCKET`), the file check skipped a non-upload event. No network call.
- **Resource diff** against a synthesis of the last commit (`HEAD`), same tool:
  - App stack: 50 → 94 resources; **0 removed**. 44 added (bucket, policy, distribution, key,
    key group, secret, two CloudFront policies, OAC, endpoints, security groups and rules, three
    Lambdas with roles, policies, log groups, schedules, notification and auto-delete helpers).
  - **Changed existing resources (3), all expected:** `WebTask` (5 new environment variables +
    1 new secret; nothing removed or changed), the web execution role policy (the signing-key
    secret added to the existing secrets statement), `WebService` (now also waits for the new task
    role policy).
  - Auth stack: unchanged (10 resources).
  - Warnings: only the existing "account unknown" and "cross-stack reference strength" notes.

## 7. Tests

New / changed in this stage:

| File                                                               | What it checks                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/storage/aws-s3-operations.test.ts` (new)                    | exact SDK commands and presigned POST conditions with a fake client; 403/404 → not found; processor adapter                                                                                                                                                                               |
| `tests/lambda/aws-runtime.test.ts` (new)                           | password loading once, ARN validation, config errors without values, cached and reset start-up                                                                                                                                                                                            |
| `tests/lambda/report-export-worker.test.ts`                        | default handler `not-configured` without env; a failing start-up claims nothing                                                                                                                                                                                                           |
| `tests/storage/s3-storage.test.ts`, `download-links.test.ts`       | real adapter by default; exports-area links (local and S3)                                                                                                                                                                                                                                |
| `tests/db/report-*.test.ts`, `evidence-pack`                       | export files in `exports/`, certificate PDFs in `files/`; token `area` claim (incl. `report-export-worker.test.ts`, whose local-file helper now reads `exports/`)                                                                                                                         |
| `infra/test/stack.test.ts` (new, 30 tests, `npm test` in `infra/`) | key validation; bucket, lifecycle, bucket policy; distribution, policies, headers; every new IAM statement; Lambda settings, subnets, security groups, endpoints, schedules, retries, logs; no secrets in env; web env + secret; outputs; existing resources present; dev vs prod removal |

**Flaky Stage 12.9 test fixed:** `tests/db/report-download.test.ts` compared the link lifetime with
a strict 5-minute upper bound computed before the request, which failed once by 16 ms
(300016 > 300000). It now compares the expiry time with `Date.now() + 300_000` taken after the
call. Test-only change.

## 8. Documentation

- `docs/DEPLOYMENT.md`: **Part 3A** (create the key pair with openssl; public key in
  `infra/keys/`, private key outside the project), **3.5** (put the private key in Secrets
  Manager, delete the local copy, restart the web service), **Part 12** (what is created,
  migrations 0035–0039 via Part 6, first-deploy checks, costs, deletion behaviour), security
  notes.
- `.env.example`: note on AWS configuration and storage areas.
- `infra/bin/infra.ts`: the public key is read from `infra/keys/files-public-<stage>.pem` by
  default, so all existing `cdk` commands in the guide work unchanged once Part 3A is done.

## 9. Deviations from the design (`docs/stage-12.10-design.md`)

| Design said                                                 | Built                                                                                     | Why                                                                                                                                          |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Files CloudFront: caching allowed per object                | Caching **disabled**                                                                      | Links are unique and short-lived (no cache benefit); a cached copy could outlive the export's expiry or deletion.                            |
| CloudFront forwards nothing extra                           | Origin request policy forwards the 2 `response-content-*` query strings                   | Needed so downloads keep the right file name and type (the S3 link sets them); found during review.                                          |
| Worker egress 443 to the S3 prefix list (+ endpoint SG)     | 443 to `0.0.0.0/0`                                                                        | The isolated subnets have no internet route, so 443 can only reach the VPC endpoints; the prefix list alone would block Secrets Manager.     |
| S3 gateway endpoint on isolated **and public** route tables | Isolated only, with an endpoint policy limited to the files bucket                        | The web containers (public subnets) reach S3 over the internet as before; limiting the endpoint narrows what the database subnets can reach. |
| Signing-key secret read by the task role                    | Read by the **execution role** (ECS injects it at start)                                  | Same pattern as the existing secrets; the running app never gets Secrets Manager permissions.                                                |
| Lambda: "CA bundle shipped with the function"               | Uses the Lambda runtime file `/var/runtime/ca-cert.pem`                                   | AWS documents that this file includes the Amazon RDS certificates; **not verified against AWS yet** — first-deploy check 1 in DEPLOYMENT.    |
| Lambda bucket variable `EXPORT_S3_BUCKET`                   | `FILE_STORAGE_S3_BUCKET` (+ `DATABASE_POOL_MAX`, `LOG_FORMAT`, `NODE_ENV`)                | Same name as the web app, so the shared storage code reads one variable.                                                                     |
| `-c filesPublicKeyFile` required                            | Default `infra/keys/files-public-<stage>.pem`; flag still overrides                       | Keeps every existing `cdk` command in DEPLOYMENT.md working.                                                                                 |
| "One infra test bundles for real"                           | Real bundling is checked by `npm run synth` (done for this report), not inside `npm test` | Keeps the infra tests fast and free of the esbuild step; recorded as a follow-up.                                                            |
| Download token: no change mentioned                         | Local download tokens gained an optional `area` claim                                     | Needed for the new `exports` area in local mode; old tokens (no claim) mean `files`.                                                         |
| App template "55 resources today"                           | 50 resources at `HEAD` (+ CDK metadata)                                                   | Counting difference only.                                                                                                                    |
| Cost: endpoint "about US$10/month"                          | Documented as an estimate of US$7–10/month                                                | The official Sydney rate was not confirmed (no AWS access); third-party sources give about US$0.01/hour.                                     |

## 10. Costs

Estimates only — see DEPLOYMENT Part 12. The only clearly recurring new cost is the Secrets
Manager interface endpoint (about US$7–10/month, one zone, rate unconfirmed) plus US$0.40/month for
the extra secret. Lambda, S3, the files CloudFront and EventBridge are expected to be small at dev
scale; the EventBridge price for these scheduled rules and the Sydney S3 rate were not confirmed.
Nothing here claims the stack is free or within a given budget.

## 11. Follow-ups (not done)

- First deployment checks (DEPLOYMENT Part 12): Lambda database TLS with the runtime CA file,
  upload → file check, signed download, export end to end. **Nothing has been tested on AWS.**
- Make `esbuild` an explicit `infra/` dev dependency (needs package approval).
- Optional opt-in infra test that runs the real bundle.
- Clean-up handler's configuration log says "no export was claimed" (worker wording); harmless.
- Certificate-expiry Lambda (Q7, needs D5). Stage 9.9 final checks remain deferred until hosting.

## 12. Verification results

| Check                                               | Result                                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full test suite (sequential, real test DB)          | **146 files, 2,766 tests passed** (first run found 3 failures in one file that still read export files from `files/`; fixed, file 7/7, then full rerun green) |
| Infrastructure tests (`infra`, `npm test`)          | **30/30 passed**                                                                                                                                              |
| Typecheck (root `npm run typecheck`, `infra` `tsc`) | clean                                                                                                                                                         |
| Lint (`npm run lint`)                               | 0 errors; 2 warnings in `src/server/training/progress.ts` (not changed in this stage)                                                                         |
| Prettier (`prettier --check .`)                     | all files formatted                                                                                                                                           |
| `npm run db:check`                                  | passed (runtime role restricted)                                                                                                                              |
| `npm run db:check:migrations`                       | passed (history, drift, append-only; no new migration)                                                                                                        |
| Production build (`npm run build`)                  | passed with the normal configuration (database stopped during the build to save memory; `next.config.ts` unchanged, SHA-256 verified)                         |
| Offline synthesis (stub and real bundle)            | passed (§6)                                                                                                                                                   |
| AWS commands                                        | **none run**                                                                                                                                                  |

## 13. Files changed in Stage 12.10

- New: `src/server/storage/aws-s3-operations.ts`, `src/lambda/aws-runtime.ts`,
  `src/lambda/aws-processor-s3.ts`, `src/lambda/file-processor-entry.ts`,
  `infra/lib/file-storage.ts`, `infra/lib/export-worker.ts`, `infra/lib/file-processor.ts`,
  `infra/lib/lambda-code.ts`, `infra/lib/files-public-key.ts`, `infra/scripts/synth-offline.mjs`,
  `infra/test/stack.test.ts`, `tests/storage/aws-s3-operations.test.ts`,
  `tests/lambda/aws-runtime.test.ts`, this report.
- Changed: `package.json`, `package-lock.json`, `src/server/storage/{config,keys,file-storage,local,s3,signed-tokens}.ts`,
  `src/app/api/files/local/[token]/route.ts`, `src/server/exports/{storage,download}.ts`,
  `src/lambda/report-export-worker.ts`, `infra/bin/infra.ts`, `infra/lib/app-stack.ts`,
  `infra/package.json`, `infra/tsconfig.json`, `docs/DEPLOYMENT.md`, `.env.example`, and the
  storage / Lambda / export tests listed in §7.
- No migration. No change to the database schema.
