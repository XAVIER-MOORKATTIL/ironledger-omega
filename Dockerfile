# Stage 1: Build Web
FROM node:24-bookworm-slim AS web-builder
WORKDIR /app
COPY apps/web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY apps/web ./
RUN npm run build

# Stage 2: Build API
FROM node:24-bookworm-slim AS api-builder
WORKDIR /app
COPY apps/api/package*.json ./
RUN npm ci --no-audit --no-fund
COPY apps/api ./
RUN npm run build
RUN npm prune --omit=dev

# Stage 3: Final Runtime
FROM python:3.13-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends tini fonts-dejavu-core fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji && rm -rf /var/lib/apt/lists/*
RUN useradd -m appuser
WORKDIR /app

# Copy Node runtime (binary only)
COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node
RUN ln -s /usr/local/bin/node /usr/local/bin/nodejs

# Copy apps
COPY --from=api-builder --chown=appuser:appuser /app/dist ./apps/api/dist
COPY --from=api-builder --chown=appuser:appuser /app/package.json ./apps/api/
COPY --from=api-builder --chown=appuser:appuser /app/node_modules ./apps/api/node_modules
COPY --from=web-builder --chown=appuser:appuser /app/dist ./apps/web/dist

# Python Setup
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY --chown=appuser:appuser services/py-worker/ /app/services/py-worker/
RUN pip install --no-cache-dir /app/services/py-worker/

# Sanity Check
RUN node -v && python -m ironledger_worker --mode ping

USER appuser
EXPOSE 10000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "apps/api/dist/index.js"]
