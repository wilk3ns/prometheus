#!/usr/bin/env bash
# minio-init (T8 P6-3, ADR-S-T8-06 "MinIO"): the ONE-SHOT that makes the object store what the stack expects, and the only service that holds MinIO's root credential besides the server itself.
#   - four buckets: quarantine, clean-vault, exports, wiki-snapshots; no anonymous access on any of them
#   - a one-day expiry on `quarantine` and `exports`, and NO expiry rule anywhere else (an expiry on the vault would delete applicants' documents)
#   - three users, each with exactly one policy (the three minio-policy-*.json beside this file): the application, the wiki curator, and the back office's read-only reader of `clean-vault`
# It is a CONVERGENCE, not a one-time setup: every run reads the server and puts right only what differs (a hand-edited policy, a policy attached by hand, a changed lifecycle, a bucket made public), so a
# second run changes nothing and says so. Any failing step ends the script with a non-zero status (set -e, no `|| true`) and the services that wait for it do not start.
#
# Credentials: the root credential and the three secret keys are FILES in the one secret volume mounted at /run/prometheus/secrets. They are read into shell variables and handed to `mc` on its STANDARD INPUT (a
# shell builtin writes the pipe, so no process ever has one in its arguments); none is an environment value of this container, none is printed. TLS: `mc` verifies the server against the stack CA only
# (/run/prometheus/pki/stack-ca.pem, copied into mc's CA directory); there is no --insecure.
set -Eeuo pipefail
umask 077

readonly SECRETS=/run/prometheus/secrets
readonly STACK_CA=/run/prometheus/pki/stack-ca.pem
readonly CONFIG=/etc/minio-init
readonly ENDPOINT=https://minio:9000
export MC_CONFIG_DIR=/tmp/mc
export MC_NO_COLOR=1

step=start
changes=0
trap 'printf "minio-init: FAILED at \"%s\" (line %s). Nothing after this step was done.\n" "$step" "$LINENO" >&2' ERR
trap 'rm -rf "$MC_CONFIG_DIR"' EXIT

say() { printf 'minio-init: %s\n' "$*"; }
fail() {
  printf 'minio-init: FAILED at "%s": %s\n' "$step" "$*" >&2
  trap - ERR
  exit 1
}
changed() {
  changes=$((changes + 1))
  say "changed: $*"
}
mcq() { mc --quiet "$@"; }

# ---- 1. the inputs: names are settings, keys are files
step="read the credentials"
read_secret() { # <file> <variable> ; the value never leaves this shell
  local file="$SECRETS/$1"
  [[ -r "$file" ]] || fail "the secret file $1 is missing or unreadable"
  IFS= read -r "$2" <"$file" || [[ -n "${!2}" ]] || fail "the secret file $1 is empty"
  [[ -n "${!2}" ]] || fail "the secret file $1 is empty"
}
read_secret root_user root_user
read_secret root_password root_password
read_secret s3_app_secret_access_key app_key
read_secret s3_curator_secret_access_key curator_key
read_secret s3_ops_read_secret_access_key ops_read_key

readonly APP_USER="${S3_APP_USER:?S3_APP_USER is not set}"
readonly CURATOR_USER="${S3_CURATOR_USER:?S3_CURATOR_USER is not set}"
readonly OPS_READ_USER="${S3_OPS_READ_USER:?S3_OPS_READ_USER is not set}"
for name in "$APP_USER" "$CURATOR_USER" "$OPS_READ_USER"; do
  [[ "$name" =~ ^[A-Za-z0-9._-]{3,20}$ ]] || fail "a user name is not 3 to 20 letters, digits, dot, dash or underscore"
  [[ "$name" != "$root_user" ]] || fail "an application user has the name of the root user"
done
[[ "$APP_USER" != "$CURATOR_USER" && "$APP_USER" != "$OPS_READ_USER" && "$CURATOR_USER" != "$OPS_READ_USER" ]] ||
  fail "the three user names are not distinct"
for key in "$app_key" "$curator_key" "$ops_read_key"; do
  ((${#key} >= 8 && ${#key} <= 40)) || fail "a secret key is not 8 to 40 characters (MinIO's limit)"
done

# ---- 2. the root session, over TLS, verified against the stack CA
step="connect as the administrator"
[[ -r "$STACK_CA" ]] || fail "the stack CA $STACK_CA is not readable"
mkdir -p "$MC_CONFIG_DIR/certs/CAs"
cp "$STACK_CA" "$MC_CONFIG_DIR/certs/CAs/stack-ca.pem"
# `mc alias set` checks the credential against the server: a wrong password or an unreachable server ends here
printf '%s\n%s\n' "$root_user" "$root_password" | mc --quiet alias set root "$ENDPOINT" >/dev/null ||
  fail "the administrator could not sign in to $ENDPOINT (wrong credential, unreachable server, or a certificate the stack CA does not sign)"
unset root_password
say "connected to $ENDPOINT as the administrator"

# ---- 3. buckets
readonly BUCKETS=(quarantine clean-vault exports wiki-snapshots)
readonly EXPIRING=(quarantine exports)
is_expiring() {
  local candidate
  for candidate in "${EXPIRING[@]}"; do [[ "$candidate" == "$1" ]] && return 0; done
  return 1
}

# the one lifecycle document that is right: ONE enabled rule, no prefix, no tag, expiry after one day
readonly ONE_DAY='^\{"status":"success","target":"[^"]*","config":\{"Rules":\[\{"Expiration":\{"Days":1\},"ID":"[A-Za-z0-9]+","Status":"Enabled"\}\]\},"updatedAt":"[^"]*"\}$'
readonly NO_LIFECYCLE='NoSuchLifecycleConfiguration'

lifecycle() { # <bucket> -> prints the document, or NONE when there is none; any other failure ends the script
  local output status=0
  output="$(mcq ilm rule ls --json "root/$1" 2>&1)" || status=$?
  if ((status == 0)); then
    printf '%s' "$output"
  elif [[ "$output" == *"$NO_LIFECYCLE"* ]]; then
    printf 'NONE'
  else
    fail "reading the lifecycle of $1 failed"
  fi
}

for bucket in "${BUCKETS[@]}"; do
  step="bucket $bucket"
  if ! mcq stat "root/$bucket" >/dev/null 2>&1; then
    mcq mb "root/$bucket" >/dev/null
    changed "bucket $bucket created"
  fi
  mcq stat "root/$bucket" >/dev/null || fail "the bucket $bucket does not exist after it was made"

  step="anonymous access on $bucket"
  access="$(mcq anonymous get "root/$bucket")"
  if [[ "$access" != *'`private`' ]]; then
    mcq anonymous set none "root/$bucket" >/dev/null
    changed "bucket $bucket was open to anonymous callers: now private"
  fi
  [[ "$(mcq anonymous get "root/$bucket")" == *'`private`' ]] || fail "$bucket is still not private"

  step="expiry on $bucket"
  document="$(lifecycle "$bucket")"
  if is_expiring "$bucket"; then
    if [[ ! "$document" =~ $ONE_DAY ]]; then
      [[ "$document" == NONE ]] || mcq ilm rule rm --all --force "root/$bucket" >/dev/null
      mcq ilm rule add --expire-days 1 "root/$bucket" >/dev/null
      changed "bucket $bucket: expiry set to one day"
    fi
    [[ "$(lifecycle "$bucket")" =~ $ONE_DAY ]] || fail "$bucket does not carry exactly the one-day expiry rule"
  else
    if [[ "$document" != NONE ]]; then
      mcq ilm rule rm --all --force "root/$bucket" >/dev/null
      changed "bucket $bucket had an expiry rule: removed (this bucket never expires)"
    fi
    [[ "$(lifecycle "$bucket")" == NONE ]] || fail "$bucket still has an expiry rule"
  fi
done
say "buckets: ${BUCKETS[*]} (private; one-day expiry on ${EXPIRING[*]})"

# ---- 4. policies and users
# MinIO keeps the lists of a policy as a SET: the server hands them back in an order of its own. A document is compared with the list elements in sorted order, nothing else normalised.
sort_csv() { # <a,b,c> -> the elements sorted, comma-separated
  local -a items
  local i j swap
  IFS=, read -ra items <<<"$1"
  for ((i = 1; i < ${#items[@]}; i++)); do
    for ((j = i; j > 0; j--)); do
      if [[ "${items[j - 1]}" > "${items[j]}" ]]; then
        swap="${items[j]}"
        items[j]="${items[j - 1]}"
        items[j - 1]="$swap"
      fi
    done
  done
  local IFS=,
  printf '%s' "${items[*]}"
}
canonical() { # <compact policy json> -> the same with every [list] sorted
  local rest="$1" out="" match before
  local pattern='\[[^][]*\]'
  while [[ "$rest" =~ $pattern ]]; do
    match="${BASH_REMATCH[0]}"
    before="${rest%%"$match"*}"
    out+="$before[$(sort_csv "${match:1:${#match}-2}")]"
    rest="${rest#*"$match"}"
  done
  printf '%s' "$out$rest"
}

policy_of() { # <policy-name> -> the compact policy document the server holds, or MISSING
  local output status=0 document
  output="$(mcq admin policy info root "$1" --json 2>&1)" || status=$?
  if ((status != 0)); then
    printf 'MISSING'
    return 0
  fi
  document="${output#*\"Policy\":}"
  printf '%s' "${document%%,\"CreateDate\"*}"
}

ensure_policy() { # <policy-name> <file>
  local name="$1" file="$CONFIG/$2" wanted
  step="policy $name"
  [[ -r "$file" ]] || fail "the policy file $2 is missing"
  wanted="$(canonical "$(tr -d '[:space:]' <"$file")")"
  [[ -n "$wanted" ]] || fail "the policy file $2 is empty"
  if [[ "$(canonical "$(policy_of "$name")")" != "$wanted" ]]; then
    mcq admin policy create root "$name" "$file" >/dev/null
    changed "policy $name written"
  fi
  [[ "$(canonical "$(policy_of "$name")")" == "$wanted" ]] || fail "the server holds a policy $name that is not the one in $2"
}

can_sign_in() { # <user> <secret-key>
  printf '%s\n%s\n' "$1" "$2" | mc --quiet alias set probe "$ENDPOINT" >/dev/null 2>&1
}

attached_policies() { # <user-info-json> -> the comma-separated policy names the user holds, empty when none
  local info="$1"
  [[ "$info" == *'"policyName":"'* ]] || return 0
  info="${info#*\"policyName\":\"}"
  printf '%s' "${info%%\"*}"
}

ensure_user() { # <user> <secret-key> <policy-name>
  local user="$1" key="$2" policy="$3" info held
  step="user $user"
  if ! can_sign_in "$user" "$key"; then
    printf '%s\n' "$key" | mcq admin user add root "$user" >/dev/null
    changed "user $user set (it did not exist, or its key differed)"
  fi
  can_sign_in "$user" "$key" || fail "the user $user cannot sign in with the key in its secret file"

  info="$(mcq admin user info root "$user" --json)"
  [[ "$info" == *'"userStatus":"enabled"'* ]] || {
    mcq admin user enable root "$user" >/dev/null
    changed "user $user was disabled: enabled"
    info="$(mcq admin user info root "$user" --json)"
  }
  [[ "$info" != *'"memberOf":[{'* ]] || fail "the user $user is a member of a group, whose policies this script does not manage"

  local -a attached
  IFS=, read -ra attached <<<"$(attached_policies "$info")"
  local present=0 other
  for other in "${attached[@]}"; do
    [[ -n "$other" ]] || continue
    if [[ "$other" == "$policy" ]]; then
      present=1
    else
      mcq admin policy detach root "$other" --user "$user" >/dev/null
      changed "user $user had the policy $other: detached"
    fi
  done
  if ((present == 0)); then
    mcq admin policy attach root "$policy" --user "$user" >/dev/null
    changed "user $user: policy $policy attached"
  fi
  held="$(attached_policies "$(mcq admin user info root "$user" --json)")"
  [[ "$held" == "$policy" ]] || fail "the user $user does not hold exactly the policy $policy"
}

ensure_policy prometheus-app minio-policy-app.json
ensure_policy prometheus-curator minio-policy-curator.json
ensure_policy prometheus-ops-read minio-policy-ops-read.json
ensure_user "$APP_USER" "$app_key" prometheus-app
ensure_user "$CURATOR_USER" "$curator_key" prometheus-curator
ensure_user "$OPS_READ_USER" "$ops_read_key" prometheus-ops-read
say "users: application, curator, ops-read (one policy each)"

step="done"
if ((changes == 0)); then
  say "done: nothing changed, the object store was already as specified"
else
  say "done: $changes change(s) made"
fi
