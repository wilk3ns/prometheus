# syntax=docker/dockerfile:1.7
# The production images of the core (ADR-S-T8-03). Built from the repository root (the build context is `src/`; the allow-list is `Dockerfile.dockerignore`):
#   docker build -f deploy/images/Dockerfile --target core    -t prometheus/core:<tag>    .
#   docker build -f deploy/images/Dockerfile --target ops-api -t prometheus/ops-api:<tag> .
# One build stage, one pruned production tree (`pnpm deploy --prod`), two runtime targets that differ only by their user and their command. The SAME image digests serve the self-hosted stack and Azure:
# nothing in an image knows which. No secret is ever an ARG, an ENV or a label; secrets are files mounted at run time (`/run/prometheus/secrets`).
#
# The base is pinned by digest (`deploy/images/base-digests.json` carries the same value; `pnpm prod-image-check` compares the label below with it).

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build
ENV CI=true
# pnpm is pinned by the repository's `packageManager` field; corepack fetches exactly that version.
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
WORKDIR /repo
# 1. manifests only: the install layer changes when a dependency does, not when a source file does
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY tests/ tests/
COPY scripts/copy-assets.mjs scripts/copy-assets.mjs
RUN pnpm install --frozen-lockfile --filter "@prometheus/core..."
# 2. the packages the core depends on, then the production build of its two entries (only the files reachable from them are emitted)
RUN pnpm --filter "@prometheus/core^..." build && pnpm --filter "@prometheus/core" build:prod
# 3. the pruned production tree: `files` in each package.json lists dist only, so no source, test or fixture is copied
RUN pnpm --filter "@prometheus/core" deploy --prod /out
# the local adapters and the test adapters are compiled into the package builds: they are NOT in a deployable image, so an accidental import fails at start instead of silently using a fake
RUN rm -rf /out/node_modules/@prometheus/infra-adapters/dist/local /out/node_modules/@prometheus/infra-adapters/dist/testing /out/node_modules/@prometheus/config/dist/dev-core.* \
 && find /out -name '*.map' -delete \
 && find /out/node_modules/.pnpm -path '*/node_modules/@prometheus/*' -name '*.js' -exec sed -i '/^\/\/# sourceMappingURL=/d' {} +

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS runtime
LABEL org.opencontainers.image.base.digest="sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5" \
      org.opencontainers.image.source="prometheus/deploy/images/Dockerfile"
WORKDIR /app
# root owns the code and nobody can write it: the service user owns nothing (every writable path is a tmpfs the compose file mounts)
COPY --from=build --chown=0:0 /out/ /app/
ENV NODE_ENV=production

FROM runtime AS core
ENV CORE_HTTP_PORT=8787
USER 10010:10010
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.CORE_HTTP_PORT||'8787')+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist-prod/server-prod.js"]

FROM runtime AS ops-api
ENV OPS_API_HTTP_PORT=8788
USER 10011:10011
EXPOSE 8788
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.OPS_API_HTTP_PORT||'8788')+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist-prod/ops-server-prod.js"]

# ---- migrate (ADR-S-T8-07): the one-shot that holds the database administrator's secret and is the ONLY image with SQL. dbmate (the pinned npm package ships its static Go binary), the DBOS schemas, role
# provisioning and the deploy gates. Its own pruned tree: no core code, no web bundle.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build-migrate
ENV CI=true
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY tests/ tests/
COPY scripts/copy-assets.mjs scripts/copy-assets.mjs
RUN pnpm install --frozen-lockfile --filter "@prometheus/migrate..."
RUN pnpm --filter "@prometheus/migrate^..." build && pnpm --filter "@prometheus/migrate" build
RUN pnpm --filter "@prometheus/migrate" deploy --prod /out
RUN rm -rf /out/node_modules/@prometheus/infra-adapters/dist/local /out/node_modules/@prometheus/infra-adapters/dist/testing /out/node_modules/@prometheus/config/dist/dev-core.* \
 && find /out -name '*.map' -delete \
 && find /out/node_modules/.pnpm -path '*/node_modules/@prometheus/*' -name '*.js' -exec sed -i '/^\/\/# sourceMappingURL=/d' {} +

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS migrate
LABEL org.opencontainers.image.base.digest="sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5" \
      org.opencontainers.image.source="prometheus/deploy/images/Dockerfile"
WORKDIR /app
COPY --from=build-migrate --chown=0:0 /out/ /app/
COPY --chown=0:0 db/migrations/ /app/db/migrations/
ENV NODE_ENV=production
USER 10014:10014
CMD ["node", "dist/main.js"]
