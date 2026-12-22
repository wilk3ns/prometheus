# The FAILING CONTROL of `pnpm prod-image-check` (ADR-S-T8-03, R1 early read M-10): an image with ONE deliberate violation per RULE (not per code). `pnpm prod-image-check:control` runs the check against it and demands that
# EVERY rule is reported by its id, so deleting any single rule makes the control fail even when another rule shares its code. A unit test keeps this file and the rule list in step (every `# RULE <id>` marker below
# names a rule, every rule has one). Never deployed, never pushed. Nothing here is a real secret or key: the values are inert placeholders, and the key header is assembled at build time.
# The base is a DIFFERENT pinned image than the real one (the pinned caddy image, already pulled for the edge): its layers are not the node base's, which is what `base-layers` must catch.
FROM caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
# RULE base-label: a base digest label that is not the pinned one
LABEL org.opencontainers.image.base.digest="sha256:0000000000000000000000000000000000000000000000000000000000000000"
# RULE label-secret: a secret-like label name
LABEL com.inert.api_key="inert-control-value"
# RULE env-secret-name: a secret-like variable name
# RULE env-name-not-allowed: and it is not on any allow-list
ENV DB_PASSWORD=inert-control-value
# RULE env-value-not-allowed: an allowed name (NODE_ENV) with another value
ENV NODE_ENV=development
# RULE env-mode-value: a rehearsal mode baked in
ENV INERT_MODE=rehearsal
# RULE env-secret-value: a value with the shape of a live key (12 inert characters after the prefix)
ENV INERT_NOTE=sk_live_INERTCONTROL
RUN set -e; \
    mkdir -p /app/node_modules/@prometheus/infra-adapters/dist/local /app/node_modules/@prometheus/infra-adapters/dist/fakes /app/node_modules/@prometheus/config/dist \
             /app/dist-prod/composition /app/cassettes /app/packages/runtime-config/dev; \
    echo "export const fake = 1;" > /app/node_modules/@prometheus/infra-adapters/dist/local/index.js; \
    echo "export const other = 1;" > /app/node_modules/@prometheus/infra-adapters/dist/fakes/index.js; \
    echo "export const dev = 1;" > /app/node_modules/@prometheus/config/dist/dev-core.js; \
    echo '{"name":"@prometheus/config","exports":{".":"./dist/index.js","./dev":"./dist/dev-core.js"}}' > /app/node_modules/@prometheus/config/package.json; \
    echo "export const x = 1;" > /app/dist-prod/composition/dev.js; \
    echo "export const x = 1;" > /app/dist-prod/dev-routes.js; \
    echo "export const x = 1;" > /app/dist-prod/mock-oidc.js; \
    echo "{}" > /app/dist-prod/bundle.js.map; \
    echo "export const x = 1; //# sourceMappingURL=a.js.map" > /app/dist-prod/with-map-comment.js; \
    echo "export const x = 1;" > /app/packages/runtime-config/dev/index.js; \
    echo "{}" > /app/cassettes/intake.json; \
    echo "{}" > /app/dist-prod/intake.cassette.json; \
    echo "inert" > /app/dist-prod/server.pem; \
    echo "INERT=1" > /app/.env.production; \
    { printf '%s%s\n' '-----BEGIN PRIVATE ' 'KEY-----'; echo "INERT"; printf '%s%s\n' '-----END PRIVATE ' 'KEY-----'; } > /app/dist-prod/key-material.json; \
    printf '%s%s%s\n' '{"kty":"EC","crv":"P-256","d' '":"' 'INERTCONTROLPRIVATEMEMBER0123456789"}' > /app/dist-prod/private-jwk.json; \
    printf '%s%s\n' 'const key = "sk_' 'live_INERTCONTROL0123";' > /app/dist-prod/stripe-live-key.js; \
    printf '%s%s\n' 'const sig = "whsec' '_INERTCONTROL0123";' > /app/dist-prod/webhook-secret.js; \
    echo "app.post('/api/v1/dev/match', () => 1);" > /app/dist-prod/dev-route.js; \
    echo "const pw = 'dev_app_core';" > /app/dist-prod/dev-password.js; \
    echo "const h = 'x-test-user';" > /app/dist-prod/hook-x-test.js; \
    echo "const h = 'stripe-fake';" > /app/dist-prod/hook-stripe-fake.js; \
    echo "const h = 'turnstile-fake';" > /app/dist-prod/hook-turnstile-fake.js; \
    echo "const h = 'MOCK_OIDC';" > /app/dist-prod/hook-mock-oidc.js; \
    head -c 17000000 /dev/zero > /app/dist-prod/oversize.js; \
    mkdir -p /srv/dist/public /srv/dist/app/assets; \
    echo "fetch('/api/v1/dev/reset');" > /srv/dist/public/leak.js; \
    echo "const hook = 'x-test-user';" > /srv/dist/app/assets/leak.js; \
    mkdir -p /app/web/client; \
    echo "<html></html>" > /app/web/client/index.html; \
    echo "not-the-pinned-binary" > /usr/bin/caddy
# RULE layer-residue: a key added by one instruction and deleted by the next. The merged filesystem no longer has it; the layer that added it still does (two layers of their own, below the plants above)
RUN { printf '%s%s\n' '-----BEGIN PRIVATE ' 'KEY-----'; echo "INERT"; printf '%s%s\n' '-----END PRIVATE ' 'KEY-----'; } > /app/dist-prod/residue-key.json
RUN rm /app/dist-prod/residue-key.json
# the markers of the rules the plants above raise (the unit test compares this list with the rules):
# RULE local-adapters-dir  RULE package-entry-unlisted  RULE dev-core-loader  RULE manifest-local-export  RULE dev-composition  RULE dev-routes-file  RULE mock-oidc-file
# RULE source-map-file  RULE source-map-comment  RULE runtime-config-dev  RULE cassette-dir  RULE cassette-file  RULE key-file-path  RULE env-file-path  RULE private-key-bytes
# RULE private-jwk-bytes  RULE stripe-live-key-bytes  RULE webhook-secret-bytes
# RULE dev-route-bytes  RULE dev-password  RULE test-hook-x-test  RULE test-hook-stripe-fake  RULE test-hook-turnstile-fake  RULE test-hook-mock-oidc  RULE file-unscanned
# RULE base-layers: the base is another image (above)
# RULE entrypoint-mismatch  RULE cmd-mismatch: this image has no node entrypoint and a Cmd of its own (below)
# RULE one-shot-missing: the role `core` runs one-shot entries by path and this image has none of them
# RULE user-root: no USER instruction, the image runs as root
# role edge: RULE caddy-label (no caddy label)  RULE caddy-binary (the file above is overwritten); `--expect-path srv/dist/public/leak.js,srv/dist/app/assets/leak.js` proves the web roots are scanned
# role web-ssr: RULE ssr-client-files (the html above)  RULE web-build-label (no label)  RULE web-build-pair-label  RULE web-build-pair-id (no label and no id file)
CMD ["node", "-e", "process.exit(0)"]
