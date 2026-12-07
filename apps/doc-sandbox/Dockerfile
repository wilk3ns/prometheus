# doc-sandbox (ENG-T5 5.1): the only process that parses an untrusted document. Zero DB / DBOS / Valkey; its only network is
# `sbx_internal` (internal: true). Build context is THIS directory with a prior `pnpm build` (dist/): `docker compose build doc-sandbox`.
# Reproducible: the base image is pinned by digest, every apk package by version and jpeg-js by lockfile (`npm ci`), so a preview
# hash (the key of a VLM cassette) changes only when one of these is bumped on purpose (`pnpm smoke:t5:rekey`).
# Build stage ONLY (TC-23 gate vi): an EMPTY NSS database for pdfsig, so it never needs a writable HOME or a tmpfs DB. certutil (nss-tools) is
# never installed in the final image.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS nssdb
RUN apk add --no-cache nss-tools=3.133-r0 && mkdir /nssdb && certutil -N --empty-password -d sql:/nssdb && chmod -R a=rX /nssdb && ls -l /nssdb

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
RUN apk add --no-cache qpdf=12.3.2-r0 mupdf-tools=1.27.2-r0 poppler-utils=25.12.0-r1 util-linux-misc=2.42.3-r1 openssl=3.5.10-r0
COPY --from=nssdb /nssdb /opt/pdfsig-nssdb
RUN chmod -R a=rX /opt/pdfsig-nssdb
WORKDIR /app
COPY package.container.json ./package.json
COPY package-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY dist ./dist
# uid 10001 owns nothing: every writable path is a tmpfs mounted by the compose file
USER 10001:10001
ENV NODE_ENV=production
CMD ["node", "dist/main.js"]
