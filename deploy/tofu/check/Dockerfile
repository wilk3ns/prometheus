# The offline checker of `deploy/tofu` (ADR-S-T8-09): OpenTofu and the three providers, nothing of ours. `check/run.mjs` builds it once and then runs it with no network.
# Since 1.10 the official image must not be run directly: the binary is copied out of it. The build is the only step that downloads: the provider builds, from the OpenTofu registry, checked against the
# checksums of the committed `.terraform.lock.hcl` (a build that differs fails).
FROM ghcr.io/opentofu/opentofu:1.12.15-minimal@sha256:35ffd67e21c7d60c14279029414942bd3e7d22683af520bc2534594f48ac88c7 AS tofu

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
COPY --from=tofu /usr/local/bin/tofu /usr/local/bin/tofu
WORKDIR /providers
COPY envs/prod/versions.tf envs/prod/.terraform.lock.hcl ./
RUN mkdir -p /plugin-cache && TF_PLUGIN_CACHE_DIR=/plugin-cache tofu init -backend=false -lockfile=readonly -no-color && rm -rf .terraform
COPY check/tofu.rc /etc/tofu.rc
ENV TF_CLI_CONFIG_FILE=/etc/tofu.rc TF_DATA_DIR=/tmp/tofu CHECKPOINT_DISABLE=1
USER 65534:65534
