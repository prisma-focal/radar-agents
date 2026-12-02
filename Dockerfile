# syntax=docker/dockerfile:1.7
# One image, two services (radar-secretary, radar-cron). No secrets in the image: they come from .env at run time.

ARG NODE_IMAGE=node:26-slim
ARG PNPM_VERSION=12.25.1

FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION} && npm cache clean --force
WORKDIR /app

# Production dependencies only.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

# `docker build --target test .` runs the typecheck and tests inside the image toolchain.
FROM base AS test
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm typecheck && pnpm test

FROM ${NODE_IMAGE} AS runtime
# supercronic: cron for containers (logs to stdout, honours TZ). Pinned by checksum. amd64 (Monolith).
ADD --checksum=sha256:e618162b8c48b42027460defcfebf68349011c99c65e263a9965623a035be48f \
    https://github.com/aptible/supercronic/releases/download/v0.2.52/supercronic-linux-amd64 /usr/local/bin/supercronic
RUN chmod 0755 /usr/local/bin/supercronic \
 && apt-get update && apt-get install -y --no-install-recommends tzdata ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    TZ=Europe/Lisbon \
    RADAR_DATA_DIR=/app/data \
    PATH=/app/bin:$PATH
WORKDIR /app

# App files are owned by root and read-only for the runtime user; only /app/data is writable.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json crontab ./
COPY bin ./bin
COPY config ./config
COPY fixtures ./fixtures
COPY src ./src
RUN mkdir -p /app/data && chown node:node /app/data

USER node
CMD ["radar", "help"]
