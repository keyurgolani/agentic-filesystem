# Agentic Filesystem web: React front end + Node server in one image (agentic-filesystem-web:local).

# ---- front end
FROM node:24-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---- server dependencies (sharp only)
FROM node:24-alpine AS deps
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---- runtime
FROM node:24-alpine
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./
COPY server/src ./src
COPY server/migrations ./migrations
COPY schemas ./schemas
COPY manifests ./manifests
COPY openapi ./openapi
COPY --from=web /web/dist ./public
# The afs CLI, so `docker compose run --rm -it ... web node /app/bin/afs set-password` works without Node on the host.
COPY cli/bin/afs ./bin/afs
COPY cli/lib ./lib
# The node user in node:*-alpine is uid/gid 1000, the owner of the NAS files.
USER 1000:1000
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.js"]
