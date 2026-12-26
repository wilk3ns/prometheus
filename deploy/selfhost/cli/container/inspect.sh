#!/bin/sh
# RUNS INSIDE A CONTAINER (the Postgres image), as root, NO network, every volume mounted READ-ONLY at /vol/<name>, this script on standard input. Prints what is on the volumes, never a value:
#   F|<volume>/<path>|<mode>|<uid:gid>|<first 16 hex of sha256>     a file (key files of the authorities show NOHASH)
#   D|<volume>/<path>|<mode>|<uid:gid>                              a directory
#   C|<volume>/<path>|<notAfter epoch>|<subject CN>                  a certificate
set -eu
for v in /vol/*; do
  [ -d "$v" ] || continue
  name="$(basename "$v")"
  find "$v" -mindepth 0 \( -type f -o -type d \) | while read -r p; do
    rel="${p#/vol/}"
    case "$rel" in */init.json | init_state/init.json | */.tmp-* | init_state/rotation | init_state/rotation/*) continue ;; esac
    if [ -d "$p" ]; then
      printf 'D|%s|%s|%s\n' "$rel" "$(stat -c '%a' "$p")" "$(stat -c '%u:%g' "$p")"
    else
      case "$rel" in init_state/pki/*.key) hash=NOHASH ;; *) hash="$(sha256sum "$p" | cut -c1-16)" ;; esac
      printf 'F|%s|%s|%s|%s\n' "$rel" "$(stat -c '%a' "$p")" "$(stat -c '%u:%g' "$p")" "$hash"
      if grep -q 'BEGIN CERTIFICATE' "$p" 2>/dev/null; then
        end="$(openssl x509 -in "$p" -noout -enddate | sed 's/^notAfter=//')"
        cn="$(openssl x509 -in "$p" -noout -subject -nameopt multiline | sed -n 's/^ *commonName *= *//p' | head -1)"
        printf 'C|%s|%s|%s\n' "$rel" "$(date -d "$end" +%s)" "$cn"
      fi
    fi
  done
done
