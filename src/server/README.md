# server

Backend-only code: business rules, data access and integrations.

- Called from Server Components, Server Actions and API route handlers in `src/app/`.
- Never import this folder from client components (`"use client"`).
- May use server-only secrets (environment variables without the `NEXT_PUBLIC_` prefix).
