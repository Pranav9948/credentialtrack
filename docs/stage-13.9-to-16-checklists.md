# Checklists for Stages 13.9 to 16

Written 2026-12-17. Preparation only: no code of these stages exists yet. Scope and reasons are in the
[plan to 20 December](accelerated-plan-to-2026-12-20.md), decisions D1 to D7 in its Section 5.

🔒 = needs an approval first. ☁️ = only possible on real AWS.

## Stage 13.9 – Final integration check

### On this computer

- [ ] New test of the whole path: signed webhook → stored event → processor → enrollment → visible through the API, with two organizations
- [ ] The same webhook twice: one event, one enrollment
- [ ] Replay through the API: the event runs again, and no second enrollment appears
- [ ] Disabled integration: the webhook and the API are refused at once
- [ ] Full test suite with one worker; infrastructure tests
- [ ] Types, lint, formatting, migration check
- [ ] Production build (with little memory: the known workaround, then restore the setting)
- [ ] Secret scan of all outgoing changes
- [ ] Manual test of the integrations pages in the browser
- [ ] Runbook: rotate a signing secret, rotate an API secret, rotate a database password, replay a failed event, remove a left-over Cognito
      client, database not reachable
- [ ] Compare the [integrator guide](integrator-guide.md) with the real answers
- [ ] Update the design and the progress report

### On AWS ☁️ 🔒

- [ ] Real token: accepted. No token, bad token, expired token: 401. Wrong scope: 403
- [ ] Secret created by the web container is opened by the webhook Lambda. The web container itself cannot open it
- [ ] The Lambdas reach the database, DynamoDB, KMS and Secrets Manager. The web container still reaches KMS and its secrets
- [ ] Unknown address: 404. Too many requests: 429. The access log holds no token and no query string
- [ ] Rotation of an app client secret
- [ ] Extra time per request of the authorizer, warm and after a cold start
- [ ] Clean-up and processor run on time, and never both with more than two connections

## Stage 14 – AI training assistant

### Before the code 🔒

- [ ] D3: search method (recommended: full-text search of PostgreSQL)
- [ ] Migration: text pieces with the organization, material and page; daily counter per person. Row security on both
- [ ] Packages: one for PDF text, one for Bedrock. Name, licence and size are shown first
- [ ] Cost limit per day; Bedrock access (D5)

### Build

- [ ] Read text from PDF, Word, PowerPoint and text files, with limits for size, pages and time
- [ ] Text is created with the material and removed with it
- [ ] Search as the signed-in person: only materials of their own courses, decided by the database
- [ ] Model adapter: Bedrock, and a test model without network. In production the test model is refused
- [ ] Every answer names its sources, and each source is checked against the search result. No source: no answer
- [ ] Fixed rules: no diagnosis, no treatment advice, no patient data. A clear note on the page
- [ ] Limit per person and day, also when two requests arrive at once
- [ ] The log holds ids, counts and duration. Never the question, the answer or material text
- [ ] The assistant can only read. It has no tool that changes anything

### Tests

- [ ] Text of another organization, of a course without access and of removed material is never found
- [ ] Hidden instructions inside a material change nothing
- [ ] Invented sources are rejected
- [ ] Set of questions that must be refused
- [ ] Model slow, not reachable or over its limit: a clear message
- [ ] Browser check with keyboard and screen reader names
- [ ] Judge real answers with the real model ☁️

## Stage 15 – Automation and reminders

### Before the code 🔒

- [ ] D4: own Lambda now, n8n later
- [ ] Migration: new message types, and one function that creates the messages. A unique key per person, reason and day count
- [ ] Days for the reminders: 90, 60, 30 and expired (recommended)

### Build

- [ ] Function for certificates that expire soon or have expired. Revoked and replaced ones are skipped
- [ ] Function for cohorts that end soon while required training is not finished
- [ ] Decide days in the time zone of the organization
- [ ] Daily Lambda with the existing pattern. Its schedule is new infrastructure code, deployment has its own approval
- [ ] Texts and links in the list of messages

### Tests

- [ ] Two runs at the same time and a repeated run: each message exists once
- [ ] A missed day is made up for on the next run
- [ ] Only active members of the organization get messages. Suspended organizations get none
- [ ] Days around a time change and at the end of a month
- [ ] The log holds counts only
- [ ] Later: email (SES answer), n8n (written licence answer)

## Stage 16 – Security and production readiness

### Can be prepared now

- [ ] D7: stricter content security policy. List every foreign address the app needs (file links, sign-in, uploads)
- [ ] Tests for the client address: a forged header must change nothing. The code trusts the last address, which is right for one load
      balancer but not for CloudFront in front of it

### Code 🔒

- [ ] Content security policy; every page and form checked in the browser
- [ ] True client address behind CloudFront (App stack change, after Option B)
- [ ] Alarms as code (D6): app errors, database space and connections, failed Lambda runs, old waiting events, failed sign-ins
- [ ] Daily cost alarm

### Review

- [ ] Every page and API route: signed in, right role, right organization
- [ ] Row security on every table, rights of every function and role
- [ ] Files: type, size, quarantine, links that expire
- [ ] Logs: no names, emails, tokens or secrets
- [ ] Integrations and assistant: limits, refusals, safe errors
- [ ] Known weaknesses in packages (`npm audit`), and a secret scan of the whole Git history
- [ ] Administrator accounts: second factor (decision needed)
- [ ] Live addresses and ids in documents: the GitHub repository is **public**

### Runbooks and proof

- [ ] Incident, leaked secret, database restore, going back to an older version
- [ ] Restore test from a backup ☁️ 🔒
- [ ] Each alarm was triggered once and arrived ☁️ 🔒
- [ ] Legal check: retention periods, AI use, privacy text (a person with legal knowledge)
