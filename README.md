# CredentialTrack

Multi-tenant B2B SaaS platform for training providers: programs, cohorts, learner enrolment,
training hours, assessments, eligibility, certificates and evidence packs.

> Portfolio project. **Synthetic data only.**

**Current status:** project setup (Stage 3) and authentication (Stage 4) are complete.

## Tech stack

| Area           | Technology                                                          |
| -------------- | ------------------------------------------------------------------- |
| App            | Next.js 16 (App Router), React 19, TypeScript 5, Tailwind CSS 4     |
| Authentication | Amazon Cognito (Managed Login), OAuth 2.0 / OpenID Connect          |
| Infrastructure | AWS CDK (TypeScript) in [`infra/`](infra/), region `ap-southeast-2` |
| Secrets        | AWS Secrets Manager                                                 |
| Quality        | ESLint, Prettier, Vitest, GitHub Actions CI                         |
| Local dev      | Node.js 24, Docker (optional)                                       |

## Project structure

```
src/
  app/                 Pages and route handlers (frontend + backend endpoints)
    auth/              /auth/login, /auth/callback, /auth/logout, /auth/error
    dashboard/         Protected: signed-in home
    profile/           Protected: view profile, edit full name (Server Action)
    api/health/        GET /api/health -> { "status": "ok" }
  components/          Reusable UI (site header)
  lib/env.ts           Public settings (NEXT_PUBLIC_*), validated with zod
  server/              Server-only code (never sent to the browser)
    env.ts             Server settings and secrets, validated with zod
    auth/              Sessions, cookies, OIDC client, token refresh, redirects
  proxy.ts             "Door guard" for protected routes
tests/                 Vitest unit + integration tests (synthetic data, mocked Cognito)
infra/                 AWS CDK app (Cognito, Secrets Manager)
```

## Authentication

### How it works

CredentialTrack uses the **OAuth 2.0 authorization code flow with PKCE**. Users type their
password only on Cognito's hosted pages, never on ours.

```
Browser            Next.js server                         Amazon Cognito
   │  GET /dashboard     │                                       │
   │────────────────────►│ proxy.ts: no session → /auth/login    │
   │  GET /auth/login    │                                       │
   │────────────────────►│ create state + nonce + PKCE verifier  │
   │◄────────────────────│ (encrypted 10-min cookie) → redirect  │
   │  sign up / sign in / verify email / reset password          │
   │────────────────────────────────────────────────────────────►│
   │◄──────────────── redirect /auth/callback?code&state ────────│
   │────────────────────►│ check state ─ code + secret + PKCE ──►│
   │                     │◄──────────── ID, access, refresh token│
   │                     │ verify ID token (signature, iss, aud, │
   │                     │ exp, nonce) → encrypted session cookie│
   │◄────────────────────│ redirect to original page             │
```

| Feature                               | Where                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| Sign up / sign in                     | Cognito Managed Login (via `/auth/login`, `?screen=signup` for sign-up)         |
| Email verification, password recovery | Cognito Managed Login                                                           |
| Session                               | Encrypted `ct_session` cookie, 7 days, renewed silently every hour              |
| Protected routes                      | `src/proxy.ts` (`/dashboard`, `/profile`) + `requireSession()` in pages/actions |
| Sign out                              | `POST /auth/logout`: revoke refresh token, delete cookie, Cognito logout        |
| Profile                               | `/profile`: update full name with the user's own access token                   |

### Security measures

- **No passwords on our servers**: Cognito hosts all credential pages.
- **PKCE, state and nonce** on every sign-in; the ID token signature is verified against
  Cognito's public keys, as well as issuer, audience, expiry and nonce.
- **Session cookie**: AES-256-GCM encrypted (unreadable and tamper-proof), `HttpOnly`,
  `SameSite=Lax`, `Secure` + `__Host-` prefix on HTTPS. Tokens never reach browser JavaScript.
- **Defense in depth**: the proxy guards routes; every protected page and Server Action
  re-checks the session.
- **Open-redirect protection**: `returnTo` only accepts same-site paths.
- **CSRF**: sign-out is POST-only with an Origin check; Server Actions are Origin-checked by Next.js.
- **Security headers**: framing blocked (`frame-ancestors 'none'`), `nosniff`, strict referrer
  policy, HSTS on HTTPS.
- **Secrets**: server-only (`src/server/env.ts`, no `NEXT_PUBLIC_` prefix), stored in AWS
  Secrets Manager, never logged or committed. Users can only write the `email` and `name`
  attributes in Cognito.

To protect a new section, add it to `config.matcher` in `src/proxy.ts` **and** call
`requireSession()` in its pages and actions.

## Getting started

### Prerequisites

- Node.js 24 and npm
- AWS CLI v2 with a profile named `credentialtrack` (only needed for Cognito)
- Docker Desktop (optional)

### 1. Install

```bash
npm install
cp .env.example .env.local
```

### 2. Deploy the Cognito stack (first time only)

```bash
cd infra
npm install
npx cdk bootstrap --profile credentialtrack   # once per account/region
npx cdk deploy --profile credentialtrack      # creates CredentialTrack-Auth-dev
node scripts/sync-env.mjs --profile credentialtrack
cd ..
```

`sync-env.mjs` copies the stack outputs and the Secrets Manager values into `.env.local`
without printing any secret. See [`infra/README.md`](infra/README.md) for all CDK commands.

### 3. Run

```bash
npm run dev            # http://localhost:3000 (port 3000 must match the Cognito callback URL)
# or with Docker:
docker compose up --build
```

## Environment variables

Defined in [`.env.example`](.env.example). Real values go in `.env.local`, which is git-ignored.

| Variable                | Secret  | Description                                                            |
| ----------------------- | ------- | ---------------------------------------------------------------------- |
| `NEXT_PUBLIC_APP_NAME`  | No      | Display name (visible in the browser)                                  |
| `NEXT_PUBLIC_APP_URL`   | No      | Base URL, no trailing slash; used for the Cognito callback             |
| `COGNITO_ISSUER_URL`    | No      | Stack output `IssuerUrl`                                               |
| `COGNITO_DOMAIN_URL`    | No      | Stack output `CognitoDomainUrl`                                        |
| `COGNITO_CLIENT_ID`     | No      | Stack output `UserPoolClientId`                                        |
| `COGNITO_CLIENT_SECRET` | **Yes** | `clientSecret` in Secrets Manager `credentialtrack/<stage>/auth`       |
| `SESSION_SECRET`        | **Yes** | Cookie encryption key (≥ 32 chars), `sessionSecret` in the same secret |

All variables are validated at startup; a missing or invalid one produces a clear error
naming the variable (never its value).

## Scripts

| Command                 | What it does                   |
| ----------------------- | ------------------------------ |
| `npm run dev`           | Start the dev server           |
| `npm run build`         | Production build               |
| `npm run lint`          | ESLint                         |
| `npm run format`        | Format all files with Prettier |
| `npm run format:check`  | Check formatting (used in CI)  |
| `npm run typecheck`     | TypeScript type check          |
| `npm test`              | Run all tests once             |
| `npm run test:watch`    | Re-run tests on file changes   |
| `npm run test:coverage` | Tests with a coverage report   |

## Tests

Tests live in [`tests/`](tests/) and use **Vitest** with **synthetic users and mocked Cognito
responses**. They need no AWS access or network. They cover:

- sign-in start (PKCE, state, nonce, redirect URL), callback (code exchange, login CSRF,
  tampered or missing flow cookie, cancellation), and sign-out (revocation, CSRF);
- the proxy (redirects, tampered/expired sessions, silent token renewal);
- session encryption, cookie chunking and expiry;
- open-redirect attempts, profile validation, environment validation and security headers.

```bash
npm test
```

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push to `main` and on
every pull request:

1. **App**: install, format check, lint, type check, tests, build, `/api/health` smoke test
2. **Infrastructure**: install, type check, `cdk synth` (no AWS credentials; never deploys)
3. **Docker**: build the development image

## Cost and cleanup (dev)

About **US$0.40/month** (one Secrets Manager secret); Cognito is free up to 10,000 monthly
active users. Remove all dev resources with:

```bash
cd infra && npx cdk destroy --profile credentialtrack
```
