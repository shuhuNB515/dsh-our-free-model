# syntax=docker/dockerfile:1
# Hardened non-root runtime image for Our Free Model Standalone (Issue #216).
#
# Security defaults:
# - Runs as unprivileged `node` user (UID/GID 1000).
# - Enables explicit opt-in non-loopback binding (`0.0.0.0`) inside the container
#   ONLY when the operator supplies a strong `OFM_ADMIN_TOKEN` (>= 24 chars).
#   The container intentionally refuses to start if `OFM_ADMIN_TOKEN` is unset.
# - Probes the minimal unauthenticated `/healthz` liveness endpoint (which
#   returns `{ "ok": true }` with no version, key, or capability metadata).

FROM node:22-bookworm-slim AS runtime

WORKDIR /app

# Create the persistent data directory owned by the non-root `node` user.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data

COPY --chown=node:node package.json LICENSE ./
COPY --chown=node:node src ./src
COPY --chown=node:node adapter ./adapter
COPY --chown=node:node locale ./locale
COPY --chown=node:node vendor ./vendor
COPY --chown=node:node packages/standalone ./packages/standalone
COPY --chown=node:node packages/local-hub ./packages/local-hub

# Remove frontend-only source files not required at runtime to keep the image lean.
RUN rm -rf /app/packages/standalone/frontend /app/packages/standalone/node_modules

ENV NODE_ENV=production \
    OFM_HOME=/data \
    OFM_HOST=0.0.0.0 \
    OFM_PORT=18900 \
    OFM_ALLOW_NON_LOOPBACK=1

VOLUME ["/data"]
EXPOSE 18900

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.OFM_PORT || '18900') + '/healthz', { signal: AbortSignal.timeout(4000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "packages/standalone/cli.mjs"]
CMD ["--data-dir", "/data"]
