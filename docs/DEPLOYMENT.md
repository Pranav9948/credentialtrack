# Deploying CredentialTrack to AWS (Stage 7.7)

A step-by-step guide for a **first deployment**, done by hand from your Windows laptop.
Every command is for **PowerShell** (VS Code: _Terminal → New Terminal_, then make sure it
says `PS`). Run commands **one at a time** and check the **Expect** line before moving on.

> ⚠️ **This creates AWS resources that cost money** (about **US$75–80 per month**, roughly
> $2.60 per day) until you delete them (Part 11). Nothing in this guide is free-tier-only.

---

## What you are building

```
Your browser
   │  HTTPS  (https://dxxxxxxxx.cloudfront.net - free AWS certificate)
   ▼
CloudFront  ──── adds a secret header ────►  Load balancer (refuses anything without it)
                                                   │
                                                   ▼
                                     ECS Fargate: 1 container running Next.js
                                                   │  TLS (certificate verified)
                                                   ▼
                                 RDS PostgreSQL 17 (private, no internet access)

Cognito (already exists) handles sign-in.  Secrets Manager holds all passwords.
```

| Resource                  | Size                     | Approx. US$/month |
| ------------------------- | ------------------------ | ----------------- |
| ECS Fargate (web)         | 0.5 vCPU, 1 GB, 24/7     | ~22               |
| RDS PostgreSQL 17         | db.t4g.micro, 20 GB gp3  | ~20               |
| Application Load Balancer | 1                        | ~20               |
| Public IPv4 addresses     | ~3 (load balancer, task) | ~11               |
| Secrets Manager           | 4 secrets                | ~2                |
| CloudFront, ECR, logs     | small                    | ~1–3              |
| **Total**                 |                          | **~75–80**        |

If your AWS account is less than 12 months old, the free tier may reduce the RDS and load
balancer cost.

**Time needed:** about 1½–2 hours the first time (most of it is waiting for AWS).

---

## Part 0 — Words you will see

| Word               | Meaning                                                               |
| ------------------ | --------------------------------------------------------------------- |
| **CDK**            | The tool that turns `infra/` code into AWS resources                  |
| **Stack**          | A group of AWS resources created together (we have two: Auth and App) |
| **ECR**            | AWS's private store for Docker images                                 |
| **ECS / Fargate**  | AWS runs our Docker container for us (no servers to manage)           |
| **RDS**            | AWS's managed PostgreSQL database                                     |
| **CloudFront**     | AWS's CDN; gives us a free `https://...cloudfront.net` address        |
| **Image tag**      | A version label for our Docker image, e.g. `v1`                       |
| **Profile**        | The saved AWS login the commands use (`credentialtrack`)              |
| **Migration task** | A one-off container that creates the database tables, then stops      |

---

## Part 1 — Check your tools (10 minutes)

Open a terminal in `D:\credentialTrack`.

**1.1 AWS CLI**

```powershell
aws --version
```

**Expect:** `aws-cli/2.x.x ...`. If "not recognized": install AWS CLI v2 from
https://aws.amazon.com/cli/ , close and reopen VS Code, try again.

**1.2 Your AWS login works**

```powershell
aws sts get-caller-identity --profile credentialtrack
```

**Expect:** JSON with `"Account": "1234..."`.

- If you see "Token has expired" / "SSO session": run `aws login --profile credentialtrack`,
  approve in the browser, then run the command again.
- If you see "The config profile (credentialtrack) could not be found": stop and tell me —
  this profile was used to create the Cognito stack, so it should exist.

**1.3 Docker is running**

Start **Docker Desktop**, wait for "Engine running", then:

```powershell
docker info --format "{{.ServerVersion}}"
```

**Expect:** a version number such as `28.x.x`.

**1.4 Your code is committed and up to date**

```powershell
git status
git log --oneline -1
```

**Expect:** `nothing to commit, working tree clean`. You will deploy exactly this commit.

**1.5 Install the infrastructure tools**

```powershell
cd infra
npm install
npm run typecheck
```

**Expect:** no errors. **Stay in the `infra` folder** until Part 4 says otherwise.

**1.6 CDK is set up in your account** (it was, for the Cognito stack)

```powershell
aws cloudformation describe-stacks --stack-name CDKToolkit --profile credentialtrack --region ap-southeast-2 --query "Stacks[0].StackStatus" --output text
```

**Expect:** `CREATE_COMPLETE` or `UPDATE_COMPLETE`.
If it says the stack does not exist: `npm run bootstrap -- --profile credentialtrack`.

---

## Part 2 — Set a spending alarm (5 minutes, strongly recommended)

So a mistake can never surprise you with a big bill:

1. Sign in to the AWS Console → search **Budgets** → **Create budget**.
2. Choose **Use a template** → **Monthly cost budget**.
3. Budget amount: **100** (USD). Email: your email. → **Create budget**.

You will get an email if the month's costs approach $100.

---

## Part 3 — Create the infrastructure (about 20–25 minutes)

**3.1 Preview what will be created** (changes nothing)

```powershell
npx cdk diff CredentialTrack-App-dev --profile credentialtrack
```

**Expect:** a long list of resources to add (VPC, database, load balancer, CloudFront, ...).
You may see warnings about "feature flags" or "cross-stack-reference strength" — they are
harmless.

**3.2 Deploy** (first time: no app image yet, so no containers start)

```powershell
npx cdk deploy CredentialTrack-App-dev --profile credentialtrack --outputs-file cdk-outputs.json
```

- It first updates the Auth stack slightly (adds exports for the App stack). That is expected.
- It asks **"Do you wish to deploy these changes (y/n)?"** (it lists the security permissions it
  will create). Type **y** and Enter.
- The database and CloudFront take the longest. **Do not close the terminal.**

**Expect, at the end:** `✅ CredentialTrack-App-dev` and an **Outputs** list like:

```
CredentialTrack-App-dev.AppUrl = https://d1abcd2efgh3ij.cloudfront.net
CredentialTrack-App-dev.ClusterName = credentialtrack-dev
CredentialTrack-App-dev.EcrRepositoryUri = 123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/credentialtrack-dev
CredentialTrack-App-dev.LogGroupName = /credentialtrack/dev
CredentialTrack-App-dev.MigrateCommand = aws ecs run-task --profile credentialtrack ...
```

These are also saved in `infra\cdk-outputs.json` (not secret; Git ignores it).

**3.3 Put the outputs into variables** (so you can copy-paste the next commands)

Replace the values with **your** outputs:

```powershell
$APP_URL = "https://d1abcd2efgh3ij.cloudfront.net"
$REPO    = "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/credentialtrack-dev"
$TAG     = "v1"
```

> If you close the terminal later, run these three lines again before continuing.

**3.4 Quick check:** open `$APP_URL` in the browser now.
**Expect:** an error page (503/504) — normal, the app is not running yet.

---

## Part 4 — Build and upload the app (15–25 minutes)

Building uses a lot of memory. First:

- Stop `npm run dev` if it is running (Ctrl + C in its terminal).
- Stop the local database: from `D:\credentialTrack`, `npm run db:stop`.
- Close Chrome tabs and other programs you don't need.

**4.1 Go to the project folder**

```powershell
cd D:\credentialTrack
```

**4.2 Log Docker in to your ECR repository**

```powershell
aws ecr get-login-password --profile credentialtrack --region ap-southeast-2 | docker login --username AWS --password-stdin $REPO.Split('/')[0]
```

**Expect:** `Login Succeeded`.

**4.3 Build the web app image** (the public address is built into it)

```powershell
docker build --target runner --build-arg NEXT_PUBLIC_APP_URL=$APP_URL -t "${REPO}:app-$TAG" .
```

**Expect (5–15 min):** ends with `naming to ...:app-v1`. If it fails with "killed" or exit code
137, the laptop ran out of memory: close more programs and run it again.

**4.4 Build the migration image**

```powershell
docker build --target migrator -t "${REPO}:migrate-$TAG" .
```

**Expect:** ends with `naming to ...:migrate-v1`.

**4.5 Upload both**

```powershell
docker push "${REPO}:app-$TAG"
docker push "${REPO}:migrate-$TAG"
```

**Expect:** each ends with `app-v1: digest: sha256:...` / `migrate-v1: digest: sha256:...`.

---

## Part 5 — Tell AWS about version v1 (about 3 minutes)

This registers the images with ECS but keeps **0** web containers, so the database can be set
up first.

```powershell
cd infra
npx cdk deploy CredentialTrack-App-dev -c imageTag=$TAG -c desiredCount=0 --profile credentialtrack --outputs-file cdk-outputs.json
```

Answer **y** if asked. **Expect:** `✅ CredentialTrack-App-dev`.

---

## Part 6 — Set up the database (about 5 minutes)

The migration task creates the database roles (`credentialtrack_owner`, `credentialtrack_app`,
`credentialtrack_rls` — exactly like your local setup) and all tables, then checks that the
app role is restricted.

**6.1 Start it.** Copy the **MigrateCommand** value from the Part 3 outputs (it is one long
line starting with `aws ecs run-task`), paste it in the terminal and press Enter.

**Expect:** a task ARN such as `arn:aws:ecs:ap-southeast-2:...:task/credentialtrack-dev/abc123...`.
Save it:

```powershell
$TASK = "arn:aws:ecs:ap-southeast-2:...paste your task ARN..."
```

**6.2 Wait until it finishes** (1–3 minutes; the command returns when the task stops)

```powershell
aws ecs wait tasks-stopped --cluster credentialtrack-dev --tasks $TASK --profile credentialtrack --region ap-southeast-2
```

**6.3 Check it succeeded**

```powershell
aws ecs describe-tasks --cluster credentialtrack-dev --tasks $TASK --profile credentialtrack --region ap-southeast-2 --query "tasks[0].containers[0].exitCode"
```

**Expect:** `0`. Anything else (or `null`) means it failed — see 6.4.

**6.4 Read its log**

```powershell
aws logs tail /credentialtrack/dev --log-stream-name-prefix migrate --since 30m --profile credentialtrack --region ap-southeast-2
```

**Expect** (near the end):

```
✅ Role credentialtrack_owner created
✅ Role credentialtrack_app created
✅ Role credentialtrack_rls created
✅ Database credentialtrack created
...
[✓] migrations applied successfully!
✅ App role OK; RLS forced on all tables; TLS: yes
✅ Database ready.
```

> **Why this works on RDS:** the RDS master user is _not_ a real superuser. Since PostgreSQL 16
> it may not even mention `SUPERUSER`, `REPLICATION` or `BYPASSRLS` when creating or changing a
> role, and no role we create can have `BYPASSRLS`. The bootstrap therefore leaves those
> attributes out (new roles never have them), makes the owner own the database through a
> temporary, automatically revoked grant, and does the in-database setup as the owner itself.
> The RLS helper role gets its row access from its own policies (migration 0014) instead of
> `BYPASSRLS`. If the log still shows _"permission denied"_, stop and send me the log.

Running the migration task again later is safe: it skips anything already done.

---

## Part 7 — Start the app and connect sign-in (about 5–10 minutes)

One command does two things: starts 1 web container, and adds your CloudFront address to
Cognito's allowed sign-in/sign-out addresses (your `http://localhost:3000` stays allowed).

```powershell
npx cdk deploy --all -c imageTag=$TAG -c appUrl=$APP_URL --profile credentialtrack --outputs-file cdk-outputs.json
```

Answer **y** if asked. **Expect:** `✅ CredentialTrack-Auth-dev` and `✅ CredentialTrack-App-dev`.
The App part waits until the container is healthy (a few minutes).

> **Important for every future deploy:** always include **both** `-c imageTag=...` **and**
> `-c appUrl=...`. Deploying without `appUrl` removes the CloudFront address from Cognito
> (sign-in then fails with `redirect_mismatch`); without `imageTag`, the app stops.

---

## Part 8 — Check it works (10 minutes)

Use a **private/incognito window**.

| #   | Do                                         | Expect                                          |
| --- | ------------------------------------------ | ----------------------------------------------- |
| 8.1 | Open `<AppUrl>/api/health`                 | `{"status":"ok"...}`                            |
| 8.2 | Open `<AppUrl>/api/health/ready`           | `{"status":"ready","checks":{"database":"ok"}}` |
| 8.3 | Open `<AppUrl>`                            | Home page, padlock 🔒 in the address bar        |
| 8.4 | Try `http://` instead of `https://`        | Automatically switches to `https://`            |
| 8.5 | **Sign in** → **Sign up** with a new email | Cognito page, then back to the app, signed in   |
| 8.6 | Create an organization, invite a learner   | Works as on localhost                           |
| 8.7 | Create a program, cohort, course           | Works as on localhost                           |

Then repeat the important parts of the manual testing guide (organizations, roles, training
hours, courses, requirements, trainers) on the AWS address.

**Note:** the AWS database is **new and empty** — your local test data is not copied.
Users are shared (same Cognito), but organizations must be created again.

**Optional security check:** the load balancer must refuse direct access.

```powershell
aws elbv2 describe-load-balancers --profile credentialtrack --region ap-southeast-2 --query "LoadBalancers[?contains(LoadBalancerName,'Creden')].DNSName" --output text
```

Open `http://<that name>` in the browser. **Expect:** `Forbidden`.

---

## Part 9 — Watching the app (logs)

```powershell
aws logs tail /credentialtrack/dev --log-stream-name-prefix web --follow --profile credentialtrack --region ap-southeast-2
```

Shows the app's log live (Ctrl + C to stop). Or in the Console: **CloudWatch → Log groups →
/credentialtrack/dev**.

---

## Part 10 — Deploying a new version later

1. Commit your changes. Pick a new tag, e.g. `$TAG = "v2"` (never reuse a tag).
2. Part 4 (build + push both images with the new tag).
3. From `infra`:
   ```powershell
   npx cdk deploy --all -c imageTag=$TAG -c appUrl=$APP_URL --profile credentialtrack --outputs-file cdk-outputs.json
   ```
4. Part 6 (run the migration task again — needed only if there are new migrations, harmless
   otherwise).

If a new version fails its health check, ECS automatically rolls back to the previous one.

---

## Part 11 — Saving money / removing everything

**11.1 Pause the web container** (saves ~$22/month; database, load balancer and IPs still cost):

```powershell
npx cdk deploy CredentialTrack-App-dev -c imageTag=$TAG -c appUrl=$APP_URL -c desiredCount=0 --profile credentialtrack
```

**11.2 Delete the whole app hosting** (stops all charges from this guide):

```powershell
npx cdk destroy CredentialTrack-App-dev --profile credentialtrack
```

Type **y**. Takes ~15 minutes. ⚠️ This **deletes the AWS database and its data** (dev setup).
Then remove the CloudFront address from Cognito:

```powershell
npx cdk deploy CredentialTrack-Auth-dev --profile credentialtrack
```

The Auth stack (Cognito) costs nothing at this size and stays.

**11.3 Check nothing is left running:** Console → **Billing → Bills** a day later, and
**CloudFormation** (only `CDKToolkit` and `CredentialTrack-Auth-dev` should remain).

---

## Troubleshooting

| Problem                                                      | What to do                                                                                          |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `Token has expired` / `SSO session`                          | `aws login --profile credentialtrack`, then repeat the command                                      |
| `cdk deploy` fails and says `ROLLBACK_COMPLETE`              | Copy the first red error line and send it to me. Nothing is half-built: CloudFormation undid it     |
| Browser shows **504/503** right after deploy                 | Wait 3–5 minutes (the container is starting), refresh                                               |
| Browser shows **502** for more than 10 minutes               | Part 9 logs: look for `Invalid server environment variables` or database errors and send them to me |
| Sign-in shows **redirect_mismatch**                          | Part 7 was run without `-c appUrl=...`; run it again with it                                        |
| Docker build ends with **killed** / **137**                  | Out of memory: close programs, stop the local database, run the build again                         |
| `docker push` says **no basic auth credentials**             | Part 4.2 login expired (12 hours): run it again                                                     |
| ECS task keeps stopping (`ECS → Clusters → Tasks → Stopped`) | Click the task → **Stopped reason**, and Part 9 logs; send both to me                               |
| Migration exit code not `0`                                  | Part 6.4 log, send it to me                                                                         |

---

## What keeps it secure (for your notes)

- **HTTPS everywhere for users**; HTTP is redirected. Cookies are secure, HttpOnly, encrypted.
- The **load balancer only accepts requests from this CloudFront distribution** (secret header);
  direct access gets 403.
- The **database has no internet access**: isolated subnets, reachable only from the app's
  security group; **TLS is required** (`rds.force_ssl`) and the app **verifies the database
  certificate** (`sslmode=verify-full` with the Amazon RDS CA bundle).
- The app connects as **`credentialtrack_app`** (no superuser, no BYPASSRLS): row-level security
  applies exactly as locally. The master and owner passwords are only used by the migration task.
- **No passwords in code or images**: Secrets Manager → injected into the container at start.
- Container runs as a **non-root user**; images are scanned for vulnerabilities on push.
- Storage encrypted; daily backups (1 day kept in dev).
