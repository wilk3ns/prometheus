# The FAILING CONTROL of `pnpm prod-image-check` (ADR-S-T8-03): an image with exactly ONE deliberate violation per code. The check must report every code against it
# (`pnpm prod-image-check:control`); a check that passes this image is broken. Never deployed, never pushed. Nothing here is a real secret: the values are inert placeholders.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
# IMAGE_UNPINNED: a base digest label that is not the pinned one
LABEL org.opencontainers.image.base.digest="sha256:0000000000000000000000000000000000000000000000000000000000000000"
# IMAGE_SECRET_ENV: a secret-like variable baked into the image
ENV DB_PASSWORD=inert-control-value
RUN set -e; \
    mkdir -p /app/node_modules/@prometheus/infra-adapters/dist/local /app/dist-prod /app/cassettes /app/packages/runtime-config/dev; \
    echo "export const fake = 1;" > /app/node_modules/@prometheus/infra-adapters/dist/local/stripe-fake.js; \
    echo "app.post('/api/v1/dev/match', () => 1);" > /app/dist-prod/dev-route.js; \
    echo "const pw = 'dev_app_core';" > /app/dist-prod/dev-password.js; \
    echo "{}" > /app/dist-prod/bundle.js.map; \
    echo "const t = 'turnstile-fake';" > /app/dist-prod/test-hook.js; \
    echo "{}" > /app/cassettes/intake.cassette.json; \
    echo "export const x = 1;" > /app/packages/runtime-config/dev/index.js; \
    mkdir -p /srv/dist/public /srv/dist/app/assets; \
    echo "fetch('/api/v1/dev/reset');" > /srv/dist/public/leak.js; \
    echo "const hook = 'x-test-user';" > /srv/dist/app/assets/leak.js; \
    mkdir -p /app/web/client; \
    echo "<html></html>" > /app/web/client/index.html
# the web-ssr role: prerendered HTML in the image (IMAGE_SSR_CLIENT_FILES, `--expect-path app/web/client/index.html`) and no web-build label (IMAGE_WEB_BUILD_MISMATCH)
# the edge role also scans the built web origins (/srv/dist): the two leaks above must be found there (`--expect-path srv/dist/public/leak.js,srv/dist/app/assets/leak.js`)
# IMAGE_ROOT_USER: no USER instruction, the image runs as root
CMD ["node", "-e", "process.exit(0)"]
