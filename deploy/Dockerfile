# Harness Hub — Zero-Dependency Node.js Container Image
# Build from repository root:
#   docker build -f deploy/Dockerfile -t harness-hub .
# Quick demo run (non-loopback 0.0.0.0 enforces login; sign in as admin / demo):
#   docker run --rm -p 127.0.0.1:18788:18788 -e HARNESS_HUB_PASSWORD=demo \
#     harness-hub start --host 0.0.0.0 --demo

FROM node:24-alpine

WORKDIR /app

# Copy pure-ESM zero-dependency runtime files
COPY package.json LICENSE README.md ./
COPY bin ./bin
COPY server ./server
COPY web ./web

# Create non-root writable state & Unified Memory directories
RUN mkdir -p /data/memory \
  && chown -R node:node /app /data

ENV NODE_ENV=production \
    HARNESS_HUB_HOST=0.0.0.0 \
    HARNESS_HUB_PORT=18788 \
    HARNESS_HUB_DATA_DIR=/data \
    HARNESS_HUB_MEMORY_DIR=/data/memory

USER node

EXPOSE 18788

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.HARNESS_HUB_PORT || 18788) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "/app/bin/harness-hub.mjs"]
CMD ["start", "--host", "0.0.0.0", "--port", "18788"]
