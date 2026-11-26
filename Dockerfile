# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# CredentialTrack - development image
# Used by docker-compose.yml for local development with hot reload.
# (A production image will be added in a later stage.)
# -----------------------------------------------------------------------------

# Base: same Node.js major version as local development (Node 24 LTS).
FROM node:24-bookworm-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# Install dependencies (cached unless package.json / package-lock.json change).
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

# Development stage: runs the Next.js dev server.
FROM base AS dev
ENV NODE_ENV=development
COPY --from=deps /app/node_modules ./node_modules
COPY . .
EXPOSE 3000
# --hostname 0.0.0.0 makes the server reachable from outside the container.
CMD ["npm", "run", "dev", "--", "--hostname", "0.0.0.0", "--port", "3000"]
