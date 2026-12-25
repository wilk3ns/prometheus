# syntax=docker/dockerfile:1.7
# The production images of the core (ADR-S-T8-03). Built from the repository root (the build context is `src/`; the allow-list is `Dockerfile.dockerignore`):
#   docker build -f deploy/images/Dockerfile --target core    -t prometheus/core:<tag>    .
#   docker build -f deploy/images/Dockerfile --target ops-api -t prometheus/ops-api:<tag> .
#   docker build -f deploy/images/Dockerfile --target web-ssr --build-arg WEB_BUILD=<id> -t prometheus/web-ssr:<tag> .   (and the edge target with the SAME WEB_BUILD)
# (The wiki-curator target at the end of the file is Debian, with its own build stage and a headless browser; curator-net, its egress sidecar, is alpine with `nft`.)
# One build stage, one pruned production tree (`pnpm deploy --prod`), two runtime targets that differ only by their user and their command (the doc-sandbox target is built from its own sources alone). The SAME image digests serve the self-hosted stack and Azure:
# nothing in an image knows which. No secret is ever an ARG, an ENV or a label; secrets are files mounted at run time (`/run/prometheus/secrets`).
#
# The base is pinned by digest (`deploy/images/base-digests.json` carries the same value; `pnpm prod-image-check` compares the label below with it).

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build
ENV CI=true
# pnpm is pinned by version AND by the sha512 of its npm tarball (the same string as `packageManager` in package.json; a unit test compares them): corepack refuses a tarball whose hash differs.
RUN corepack enable && corepack prepare pnpm@12.21.0+sha512.66fd8278ee28935ce951792d34367ff3af5c432a2756445823029533835b8da529bbe0be5130afd56ed0713fb8789e47bad82d93bd5ae2fe54b15562d6276ef0 --activate
WORKDIR /repo
# 1. manifests only: the install layer changes when a dependency does, not when a source file does
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY tests/ tests/
COPY scripts/copy-assets.mjs scripts/copy-assets.mjs
COPY deploy/images/image-allowlist.json deploy/images/prune-package-tree.mjs /prune/
RUN pnpm install --frozen-lockfile --filter "@prometheus/core..."
# 2. the packages the core depends on AT RUN TIME (a dev dependency, such as the evals, is neither in this context nor in the image), then the production build of its two entries (only the files reachable from them are emitted)
RUN pnpm --filter-prod "@prometheus/core^..." build && pnpm --filter "@prometheus/core" build:prod
# 3. the pruned production tree: `files` in each package.json lists dist only, so no source, test or fixture is copied
RUN pnpm --filter "@prometheus/core" deploy --prod /out
# the local adapters, the test adapters and the dev config loader are compiled into the package builds and exported by their manifests: the prune script keeps of each listed package only what
# `image-allowlist.json` names and removes the `./dev`, `./local` and `./testing` exports, so an accidental import fails at start instead of silently using a fake (R1 early read M-11)
RUN node /prune/prune-package-tree.mjs /out \
 && find /out -name '*.map' -delete \
 && find /out/node_modules/.pnpm -path '*/node_modules/@prometheus/*' -name '*.js' -exec sed -i '/^\/\/# sourceMappingURL=/d' {} +

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS runtime
LABEL org.opencontainers.image.base.digest="sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5" \
      org.opencontainers.image.source="prometheus/deploy/images/Dockerfile"
WORKDIR /app
# root owns the code and nobody can write it: the service user owns nothing (every writable path is a tmpfs the compose file mounts)
COPY --from=build --chown=0:0 /out/ /app/
# the ONE health script of core, ops-api and web-ssr: https to the bind address, the server name and the stack CA verified (the listeners are TLS only, so a plain-HTTP probe could never pass)
COPY --chown=0:0 deploy/images/healthcheck.mjs /app/healthcheck.mjs
ENV NODE_ENV=production

FROM runtime AS core
ENV CORE_HTTP_PORT=8787 PROMETHEUS_SERVICE=core
USER 10010:10010
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "/app/healthcheck.mjs"]
CMD ["node", "dist-prod/server-prod.js"]

FROM runtime AS ops-api
ENV OPS_API_HTTP_PORT=8788 PROMETHEUS_SERVICE=ops-api
USER 10011:10011
EXPOSE 8788
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "/app/healthcheck.mjs"]
CMD ["node", "dist-prod/ops-server-prod.js"]

# ---- migrate (ADR-S-T8-07): the one-shot that holds the database administrator's secret and is the ONLY image with SQL. dbmate (the pinned npm package ships its static Go binary), the DBOS schemas, role
# provisioning and the deploy gates. Its own pruned tree: no core code, no web bundle.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build-migrate
ENV CI=true
RUN corepack enable && corepack prepare pnpm@12.21.0+sha512.66fd8278ee28935ce951792d34367ff3af5c432a2756445823029533835b8da529bbe0be5130afd56ed0713fb8789e47bad82d93bd5ae2fe54b15562d6276ef0 --activate
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY tests/ tests/
COPY scripts/copy-assets.mjs scripts/copy-assets.mjs
COPY deploy/images/image-allowlist.json deploy/images/prune-package-tree.mjs /prune/
RUN pnpm install --frozen-lockfile --filter "@prometheus/migrate..."
RUN pnpm --filter "@prometheus/migrate^..." build && pnpm --filter "@prometheus/migrate" build
RUN pnpm --filter "@prometheus/migrate" deploy --prod /out
RUN node /prune/prune-package-tree.mjs /out \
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

# ---- edge (ADR-S-T8-03, -04, -07): Caddy plus the three built web origins. Caddy is the pinned `caddy` image's own binary (a static Go program); the entry that renders its configuration at start is Node, so the
# base stays the pinned node-alpine. The web builds are the P3 builds unedited: `web-public` prerenders with the placeholder origin `https://site.invalid` and every build is `prod` (no VITE_VENDOR_ADAPTERS, no
# PUBLIC_PAYMENT_UI); nothing deployment-specific is baked in. The entry (`apps/edge`) copies the public build to a tmpfs, substitutes the origins, renders `/runtime-config.js` and runs the CSP hash pass.
FROM caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS caddy-bin

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build-edge
ENV CI=true
RUN corepack enable && corepack prepare pnpm@12.21.0+sha512.66fd8278ee28935ce951792d34367ff3af5c432a2756445823029533835b8da529bbe0be5130afd56ed0713fb8789e47bad82d93bd5ae2fe54b15562d6276ef0 --activate
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.web.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY tests/ tests/
COPY deploy/edge/ deploy/edge/
COPY scripts/copy-assets.mjs scripts/copy-assets.mjs
COPY scripts/vite/ scripts/vite/
COPY deploy/images/image-allowlist.json deploy/images/prune-package-tree.mjs /prune/
RUN pnpm install --frozen-lockfile --filter "@prometheus/edge..." --filter "@prometheus/web-ssr..." --filter "@prometheus/web-public..." --filter "@prometheus/web-app..." --filter "@prometheus/web-ops..."
RUN pnpm --filter "@prometheus/edge^..." --filter "@prometheus/web-ssr^..." --filter "@prometheus/web-public^..." --filter "@prometheus/web-app^..." --filter "@prometheus/web-ops^..." build
RUN pnpm --filter "@prometheus/web-public" build && pnpm --filter "@prometheus/web-app" build && pnpm --filter "@prometheus/web-ops" build && pnpm --filter "@prometheus/edge" build && pnpm --filter "@prometheus/web-ssr" build
RUN pnpm --filter "@prometheus/edge" deploy --prod /out && pnpm --filter "@prometheus/web-ssr" deploy --prod /out-ssr
RUN node /prune/prune-package-tree.mjs /out && node /prune/prune-package-tree.mjs /out-ssr \
 && find /out /out-ssr /repo/apps/web-public/dist /repo/apps/web-app/dist /repo/apps/web-ops/dist -name '*.map' -delete \
 && find /out/node_modules/.pnpm /out-ssr/node_modules/.pnpm -path '*/node_modules/@prometheus/*' -name '*.js' -exec sed -i '/^\/\/# sourceMappingURL=/d' {} +
# the identity of the web-public build (its prerendered client AND its server bundle): the edge serves the client's hashed `/_astro` files and the SSR renders pages that link to them, so the two images
# must come from this one build. `prod-image-check` compares this file (and the label) of both images (IMAGE_WEB_BUILD_MISMATCH).
RUN cd /repo/apps/web-public/dist && find client server -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1 > /repo/web-build.id

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS edge
# WEB_BUILD: the caller's identity of the web build, the SAME value for the edge and web-ssr targets (a commit id in CI); /app/web-build.id is its content proof
ARG WEB_BUILD
LABEL org.opencontainers.image.base.digest="sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5" \
      org.opencontainers.image.source="prometheus/deploy/images/Dockerfile" \
      com.prometheus.edge.caddy.digest="sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0" \
      com.prometheus.web-build="${WEB_BUILD}"
WORKDIR /app
# root owns all of it and nobody can write it: the service user owns nothing; every writable path (/run/edge, /data, /config, /tmp) is a tmpfs or volume the compose file mounts
COPY --from=caddy-bin --chown=0:0 /usr/bin/caddy /usr/bin/caddy
COPY --from=build-edge --chown=0:0 /out/ /app/
COPY --from=build-edge --chown=0:0 /repo/web-build.id /app/web-build.id
# the CSP pins and the inline-block gate of the web-public build: the SAME file the build ran, so the entry's hash pass and the build cannot disagree
COPY --from=build-edge --chown=0:0 /repo/apps/web-public/csp/inline-hashes.mjs /repo/apps/web-public/csp/inline-hashes.json /app/csp/
COPY --from=build-edge --chown=0:0 /repo/apps/web-public/dist/client/ /srv/dist/public/
COPY --from=build-edge --chown=0:0 /repo/apps/web-app/dist/ /srv/dist/app/
COPY --from=build-edge --chown=0:0 /repo/apps/web-ops/dist/ /srv/dist/ops/
ENV NODE_ENV=production XDG_DATA_HOME=/data XDG_CONFIG_HOME=/config
USER 10013:10013
EXPOSE 8443 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:2020/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]

# ---- web-ssr (ADR-S-T8-03, ruling P5b-4a): the server-rendered public wiki. It runs the web-public SERVER bundle (`dist/server`, from the SAME build stage as the edge, because the edge serves the hashed
# `/_astro` files these pages link to) behind the shared managed server: TLS only, `/healthz`, `/readyz`, the 20 s drain. No `dist/client` (the bundle's own static handler finds nothing and the edge
# serves every static file), no API credential, and no node_modules beyond what the bundle imports (`preact`) and what the entry needs (the serve, secrets-file, contracts and runtime-config packages).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS web-ssr
ARG WEB_BUILD
LABEL org.opencontainers.image.base.digest="sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5" \
      org.opencontainers.image.source="prometheus/deploy/images/Dockerfile" \
      com.prometheus.web-build="${WEB_BUILD}"
WORKDIR /app
COPY --from=build-edge --chown=0:0 /out-ssr/ /app/
COPY --from=build-edge --chown=0:0 /repo/apps/web-public/dist/server/ /app/web/server/
COPY --from=build-edge --chown=0:0 /repo/web-build.id /app/web-build.id
COPY --chown=0:0 deploy/images/healthcheck.mjs /app/healthcheck.mjs
ENV NODE_ENV=production WEB_SSR_HTTP_PORT=7111 PROMETHEUS_SERVICE=web-ssr
USER 10015:10015
EXPOSE 7111
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "/app/healthcheck.mjs"]
CMD ["node", "dist/main.js"]

# ---- curator-net (ADR-S-T8-06, T8 P6-6): the sidecar that owns the wiki-curator's network namespace and loads its egress rules. Two files of ours on the pinned base plus `nft`, pinned by version; no
# node_modules. The compose file runs it as root with NET_ADMIN only (loading rules needs both); the image itself names an unprivileged user.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS curator-net
LABEL org.opencontainers.image.base.digest="sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5" \
      org.opencontainers.image.source="prometheus/deploy/images/Dockerfile"
RUN apk add --no-cache nftables=1.1.6-r1
WORKDIR /app
COPY --chown=0:0 deploy/images/curator-net/curator-net.mjs deploy/images/curator-net/egress-rules.mjs /app/
ENV NODE_ENV=production
USER 65534:65534
CMD ["node", "curator-net.mjs"]

# ---- doc-sandbox (ENG-T5 5.1, ADR-019; T8 P6-4): the only process that parses an untrusted document, built here so `up --build` produces it with no prior host build. The runtime stages are the SAME
# commands on the same pinned base as `apps/doc-sandbox/Dockerfile` (the dev stack's; `test/doc-sandbox-image.test.ts` holds the two together): the apk packages are pinned by version and jpeg-js by
# lockfile, so a preview hash (the key of a VLM cassette) changes only when one of these is bumped on purpose (`pnpm smoke:t5:rekey`). The app imports nothing from the monorepo.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build-sandbox
ENV CI=true
RUN corepack enable && corepack prepare pnpm@12.21.0+sha512.66fd8278ee28935ce951792d34367ff3af5c432a2756445823029533835b8da529bbe0be5130afd56ed0713fb8789e47bad82d93bd5ae2fe54b15562d6276ef0 --activate
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY tests/ tests/
# only the sandbox's own dependencies (no `...`: its workspace devDependencies are for its tests, and the sources import none of them)
RUN pnpm install --frozen-lockfile --filter "@prometheus/doc-sandbox"
RUN pnpm --filter "@prometheus/doc-sandbox" build \
 && find apps/doc-sandbox/dist -name '*.map' -delete \
 && find apps/doc-sandbox/dist -name '*.js' -exec sed -i '/^\/\/# sourceMappingURL=/d' {} +

# Build stage ONLY (TC-23 gate vi): an EMPTY NSS database for pdfsig, so it never needs a writable HOME or a tmpfs DB. certutil (nss-tools) is never installed in the final image.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS nssdb
RUN apk add --no-cache nss-tools=3.133-r0 && mkdir /nssdb && certutil -N --empty-password -d sql:/nssdb && chmod -R a=rX /nssdb && ls -l /nssdb

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS doc-sandbox
LABEL org.opencontainers.image.base.digest="sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5" \
      org.opencontainers.image.source="prometheus/deploy/images/Dockerfile"
RUN apk add --no-cache qpdf=12.3.2-r0 mupdf-tools=1.27.2-r0 poppler-utils=25.12.0-r1 util-linux-misc=2.42.3-r1 openssl=3.5.10-r0
COPY --from=nssdb /nssdb /opt/pdfsig-nssdb
RUN chmod -R a=rX /opt/pdfsig-nssdb
WORKDIR /app
COPY apps/doc-sandbox/package.container.json ./package.json
COPY apps/doc-sandbox/package-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --from=build-sandbox --chown=0:0 /repo/apps/doc-sandbox/dist ./dist
# uid 10001 owns nothing: every writable path is a tmpfs mounted by the compose file
USER 10001:10001
ENV NODE_ENV=production
CMD ["node", "dist/main.js"]

# ---- wiki-curator (ADR-S-T8-02, -03; T8 P6-5): the crawler and its headless browser. NOT alpine: Playwright supports Chromium only on glibc, and the native optional packages the tree installs must be the
# glibc ones, so the whole chain (build, browser, runtime) is the pinned Debian slim image.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build-curator
ENV CI=true
RUN corepack enable && corepack prepare pnpm@12.21.0+sha512.66fd8278ee28935ce951792d34367ff3af5c432a2756445823029533835b8da529bbe0be5130afd56ed0713fb8789e47bad82d93bd5ae2fe54b15562d6276ef0 --activate
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY tests/ tests/
COPY scripts/copy-assets.mjs scripts/copy-assets.mjs
COPY deploy/images/image-allowlist.json deploy/images/prune-package-tree.mjs /prune/
RUN pnpm install --frozen-lockfile --filter "@prometheus/wiki-curator..."
RUN pnpm --filter "@prometheus/wiki-curator^..." build && pnpm --filter "@prometheus/wiki-curator" build:prod
RUN pnpm --filter "@prometheus/wiki-curator" deploy --prod /out
RUN node /prune/prune-package-tree.mjs /out \
 && find /out -name '*.map' -delete \
 && find /out/node_modules/.pnpm -path '*/node_modules/@prometheus/*' -name '*.js' -exec sed -i '/^\/\/# sourceMappingURL=/d' {} +

# the browser is downloaded by the installer of the SAME playwright-core the tree runs, so its revision can never drift from the library; only the headless shell (no full Chromium, Firefox or WebKit; the
# installer's ffmpeg is for video recording, which nothing does, and is deleted), and its bytes are pinned: a playwright upgrade changes this hash on purpose
FROM build-curator AS curator-browser
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN node /out/node_modules/.pnpm/playwright-core@*/node_modules/playwright-core/cli.js install --only-shell chromium \
 && rm -rf /ms-playwright/.links /ms-playwright/ffmpeg-* \
 && echo "24eb0a14de64ab0c9c2e283a5512ca817db64af8fd853cdb4d818f19a8e23b9b  $(echo /ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell)" | sha256sum -c -

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS wiki-curator
LABEL org.opencontainers.image.base.digest="sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202" \
      org.opencontainers.image.source="prometheus/deploy/images/Dockerfile"
# the libraries the headless shell links against, from the Debian snapshot of the base image's own date (the comment in its debian.sources), so a rebuild installs the same versions
RUN sed -i -e 's#^URIs: http://deb.debian.org/debian-security$#URIs: http://snapshot.debian.org/archive/debian-security/20261218T000000Z#' \
           -e 's#^URIs: http://deb.debian.org/debian$#URIs: http://snapshot.debian.org/archive/debian/20261218T000000Z#' /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Check-Valid-Until=false update \
 && apt-get install -y --no-install-recommends fonts-liberation libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 \
      libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
 && apt-get clean && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/cache/ldconfig/aux-cache
WORKDIR /app
COPY --from=build-curator --chown=0:0 /out/ /app/
COPY --from=curator-browser --chown=0:0 /ms-playwright/ /ms-playwright/
COPY --chown=0:0 deploy/images/heartbeat-check.mjs /app/heartbeat-check.mjs
# the reviewed launch catalogue (`dist-prod/seed-prod.js` refuses any other bytes)
COPY --chown=0:0 fixtures/wiki/az-launch-targets.json /app/fixtures/az-launch-targets.json
# HOME is a tmpfs at run time: Chromium writes its crash and profile files there, and nowhere else is writable
ENV NODE_ENV=production PROMETHEUS_SERVICE=wiki-curator PLAYWRIGHT_BROWSERS_PATH=/ms-playwright HOME=/tmp
USER 10012:10012
# no listener: the process rewrites a heartbeat file after its loops pass
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
  CMD ["node", "/app/heartbeat-check.mjs"]
CMD ["node", "dist-prod/curator-server-prod.js"]
