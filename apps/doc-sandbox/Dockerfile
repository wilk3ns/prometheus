# doc-sandbox (ENG-T5 5.1): the only process that parses an untrusted document. Zero DB / DBOS / Valkey; its only network is
# `sbx_internal` (internal: true). Build context is THIS directory with a prior `pnpm build` (dist/): `docker compose build doc-sandbox`.
FROM node:24-alpine
RUN apk add --no-cache qpdf mupdf-tools poppler-utils util-linux-misc openssl
WORKDIR /app
COPY package.container.json ./package.json
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY dist ./dist
# uid 10001 owns nothing: every writable path is a tmpfs mounted by the compose file
USER 10001:10001
ENV NODE_ENV=production
CMD ["node", "dist/main.js"]
