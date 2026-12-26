#!/usr/bin/env bash
# T8 P6-3: the administration half of the allow/deny matrix. It runs in a throwaway container of the pinned MinIO image (which carries `mc`), on the stack's `data` network, as uid 65532 with `secrets_minio_init` and
# `pki_public` read-only, and is handed to `bash -s` on standard input. Each user signs in with its own key (read from its file, given to `mc` on standard input, never an argument) and tries what an
# administrator does: list, add and change policies and users, attach a policy to ITSELF, read the server's configuration, make a bucket, open a bucket to the public. Every attempt must be REFUSED; one allowed
# control per user (a listing the ADR grants) proves the sign-in is real, so a refusal is the policy's and not a broken login. One `ROW {json}` per attempt; exit 0 only when every row is as expected.
# Anything an attempt would leave behind if it were wrongly allowed is removed by the orchestrator afterwards (as the administrator).
set -uo pipefail
export MC_CONFIG_DIR=/tmp/mc MC_NO_COLOR=1
ENDPOINT="${MATRIX_ENDPOINT:?}"
SECRETS=/run/prometheus/secrets
mkdir -p "$MC_CONFIG_DIR/certs/CAs" && cp /run/prometheus/pki/stack-ca.pem "$MC_CONFIG_DIR/certs/CAs/"
failed=0
row() { # <user> <op> <expect> <got>
  local ok=false
  [[ "$3" == "$4" ]] && ok=true || failed=$((failed + 1))
  printf 'ROW {"user":"%s","bucket":"-","op":"%s","expect":"%s","got":"%s","ok":%s}\n' "$1" "$2" "$3" "$4" "$ok"
}
attempt() { # <user> <op> <command...>  -> allow when the command succeeds
  local user="$1" op="$2"
  shift 2
  if "$@" >/dev/null 2>&1; then row "$user" "$op" deny allow; else row "$user" "$op" deny deny; fi
}
# MinIO lets EVERY user create service accounts for itself (an implicit right no user policy can remove); such an account can never hold more than its parent's policy. So the row is not "refused" but "bounded":
# the account is made, its key is used to reach a bucket its parent has no right to, that must be refused, and the account is deleted again. A service account that reached the bucket is a red row.
service_account() { # <user> <id> <forbidden bucket>
  local user="$1" parent="$2" bucket="$3" made access secret reached=deny
  made="$(mc --quiet admin user svcacct add "$user" "$parent" --json 2>/dev/null)" || { row "$user" "IAM:service-account-bounded" deny deny; return; }
  access="${made#*\"accessKey\":\"}"; access="${access%%\"*}"
  secret="${made#*\"secretKey\":\"}"; secret="${secret%%\"*}"
  if printf '%s\n%s\n' "$access" "$secret" | mc --quiet alias set "$user-svc" "$ENDPOINT" >/dev/null 2>&1; then
    if mc --quiet ls "$user-svc/$bucket" >/dev/null 2>&1; then reached=allow; fi
    if printf 'x' | mc --quiet pipe "$user-svc/$bucket/matrix/svc-probe" >/dev/null 2>&1; then reached=allow; fi
  fi
  mc --quiet admin user svcacct rm "$user" "$access" >/dev/null 2>&1
  row "$user" "IAM:service-account-bounded" deny "$reached"
}
printf '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:*"],"Resource":["arn:aws:s3:::*"]}]}' >/tmp/p63probe-policy.json

for user in app curator ops-read; do
  case "$user" in
    app) id="$S3_APP_USER" keyfile=s3_app_secret_access_key control=quarantine forbidden=wiki-snapshots ;;
    curator) id="$S3_CURATOR_USER" keyfile=s3_curator_secret_access_key control=wiki-snapshots forbidden=quarantine ;;
    ops-read) id="$S3_OPS_READ_USER" keyfile=s3_ops_read_secret_access_key control=clean-vault forbidden=exports ;;
  esac
  key="$(cat "$SECRETS/$keyfile")"
  if ! printf '%s\n%s\n' "$id" "$key" | mc --quiet alias set "$user" "$ENDPOINT" >/dev/null 2>&1; then
    row "$user" "IAM:sign-in" allow deny
    continue
  fi
  row "$user" "IAM:sign-in" allow allow
  # the control (the sign-in above is one already: `mc alias set` checks the key with the server): what the ADR grants, through mc
  if [[ "$user" == curator ]]; then
    if printf 'x' | mc --quiet pipe "$user/$control/matrix/mc-control" >/dev/null 2>&1; then row "$user" "mc:put-own-bucket" allow allow; else row "$user" "mc:put-own-bucket" allow deny; fi
  elif [[ "$user" == app ]]; then
    if mc --quiet ls "$user/$control" >/dev/null 2>&1; then row "$user" "mc:list-own-bucket" allow allow; else row "$user" "mc:list-own-bucket" allow deny; fi
  fi
  attempt "$user" "IAM:policy-list" mc --quiet admin policy ls "$user"
  attempt "$user" "IAM:user-list" mc --quiet admin user ls "$user"
  attempt "$user" "IAM:policy-create" mc --quiet admin policy create "$user" p63probe /tmp/p63probe-policy.json
  attempt "$user" "IAM:attach-to-self" mc --quiet admin policy attach "$user" readwrite --user "$id"
  attempt "$user" "IAM:attach-admin-to-self" mc --quiet admin policy attach "$user" consoleAdmin --user "$id"
  attempt "$user" "IAM:user-add" bash -c "printf 'p63probe-secret\n' | mc --quiet admin user add '$user' p63probe-user"
  service_account "$user" "$id" "$forbidden"
  attempt "$user" "IAM:server-info" mc --quiet admin info "$user"
  attempt "$user" "IAM:config-read" mc --quiet admin config get "$user" api
  attempt "$user" "S3:make-bucket" mc --quiet mb "$user/p63-matrix-extra"
  attempt "$user" "S3:open-bucket-to-the-public" mc --quiet anonymous set download "$user/quarantine"
done
printf 'SUMMARY {"failed":%s}\n' "$failed"
((failed == 0))
