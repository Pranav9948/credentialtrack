# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# CredentialTrack images
#   dev       local development with hot reload (docker-compose.yml)
#   runner    production web server (AWS ECS Fargate)           --target runner
#   migrator  one-off database setup + migrations (AWS ECS task) --target migrator
# See docs/DEPLOYMENT.md.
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

# ----------------------------------------------------------------- production

# Amazon RDS certificate bundle: the app and the migrator verify the database's TLS
# certificate against it (sslmode=verify-full).
FROM base AS rds-ca
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /certs/rds-global-bundle.pem
RUN chmod 644 /certs/rds-global-bundle.pem

# Build: NEXT_PUBLIC_* values are compiled into the bundle, so the public URL of the
# deployment (the CloudFront address) must be given at build time.
FROM base AS build
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_APP_NAME=CredentialTrack
ENV NODE_ENV=production \
    NEXT_PUBLIC_APP_URL=${NEXT_PUBLIC_APP_URL} \
    NEXT_PUBLIC_APP_NAME=${NEXT_PUBLIC_APP_NAME}
RUN test -n "$NEXT_PUBLIC_APP_URL" || (echo "Build with --build-arg NEXT_PUBLIC_APP_URL=https://..." && exit 1)
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# public/ may be empty (and then absent in a fresh clone).
RUN mkdir -p public && npm run build

# Runner: only the standalone server, static files and the CA bundle. Runs as non-root.
FROM node:24-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --from=rds-ca /certs /certs
USER node
EXPOSE 3000
CMD ["node", "server.js"]

# Migrator: creates the database roles and runs the Drizzle migrations, then exits.
FROM base AS migrator
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json drizzle.config.ts tsconfig.json ./
COPY drizzle ./drizzle
COPY scripts/db ./scripts/db
COPY src/server/db/schema.ts ./src/server/db/schema.ts
COPY --from=rds-ca /certs /certs
USER node
CMD ["node", "scripts/db/deploy-migrate.mts"]
