#!/bin/sh
# RUNS INSIDE A CONTAINER (the Postgres image: it carries openssl 3), as root, with NO network, reading this script on standard input. Mounts: /vol/init_state, /vol/pki_public and every secret volume.
# Environment: DOMAIN, EDGE_NAMES (comma separated: every name the edge serves, from the edge matrix), REHEARSAL (1|0), OWNERS (lines "<volume> <uid> <gid>"), LEAF_DAYS (default 397), RENEW_DAYS (default 30).
# Two certificate authorities, both with their private keys ONLY in /vol/init_state (ADR-S-T8-05, A1 M-8): the stack CA signs the leaves of the internal TLS (SAN = service name), the edge CA is
# name-constrained (DNS names and e-mail addresses to the public domain, every IP address excluded: P6-1, R1 phase A) and signs the one browser-facing leaf. A leaf is kept while it is valid, signed by the current CA, matches its key and names what it must, and has more than
# RENEW_DAYS left; otherwise it is re-issued. Prints one line per file ("leaf <volume>/<path> <action> <notAfter epoch>"); no key and no secret is ever printed.
set -eu
umask 077
LEAF_DAYS="${LEAF_DAYS:-397}"
RENEW_DAYS="${RENEW_DAYS:-30}"
STATE=/vol/init_state/pki
W=/tmp/pki
mkdir -p "$STATE" "$W"
chmod 0700 /vol/init_state "$STATE"

owner_of() { # <volume> -> "uid gid"
  printf '%s\n' "$OWNERS" | awk -v v="$1" '$1 == v { print $2, $3 }'
}

# ---- the authorities (created once, never replaced)
make_ca() { # <name> <subject> <extra -addext argument or empty>
  if [ -f "$STATE/$1.key" ] && [ -f "$STATE/$1.pem" ]; then return 0; fi
  if [ -f "$STATE/$1.key" ] || [ -f "$STATE/$1.pem" ]; then
    echo "PKI_INCONSISTENT: the $1 authority has only one of its two files" >&2
    exit 3
  fi
  openssl ecparam -name prime256v1 -genkey -noout -out "$W/$1.key"
  if [ -n "$3" ]; then
    openssl req -x509 -new -key "$W/$1.key" -sha256 -days 3650 -subj "$2" -out "$W/$1.pem" \
      -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" -addext "$3"
  else
    openssl req -x509 -new -key "$W/$1.key" -sha256 -days 3650 -subj "$2" -out "$W/$1.pem" \
      -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign"
  fi
  mv "$W/$1.key" "$STATE/$1.key"
  mv "$W/$1.pem" "$STATE/$1.pem"
  chmod 0400 "$STATE/$1.key"
  chmod 0444 "$STATE/$1.pem"
  echo "ca $1 created"
}
make_ca stack-ca "/CN=Prometheus self-hosted stack CA" ""
# A constraint binds only the name TYPES it lists, so DNS alone left IP and e-mail names unconstrained. This applies to a NEW authority only: an existing one is never replaced (make_ca returns early), so a
# deployment made before keeps its CA and the trust its owner gave it.
make_ca edge-ca "/CN=Prometheus self-hosted edge CA ($DOMAIN)" "nameConstraints=critical,permitted;DNS:$DOMAIN,permitted;email:$DOMAIN,excluded;IP:0.0.0.0/0.0.0.0,excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0"

# ---- leaves
san_extension() { # <comma separated names> -> subjectAltName value; "IP:x" tokens stay IP entries
  printf '%s' "$1" | awk -v RS=, '{ sub(/\n$/, ""); printf "%s%s", (NR > 1 ? "," : ""), ($0 ~ /^IP:/ ? $0 : "DNS:" $0) }'
}

leaf_valid() { # <ca> <cert> <key> <names>
  [ "${FORCE_LEAVES:-0}" != 1 ] || return 1
  [ -f "$2" ] && [ -f "$3" ] || return 1
  openssl x509 -in "$2" -noout -checkend $((RENEW_DAYS * 86400)) >/dev/null 2>&1 || return 1
  openssl verify -CAfile "$STATE/$1.pem" "$2" >/dev/null 2>&1 || return 1
  [ "$(openssl x509 -in "$2" -noout -pubkey | sha256sum)" = "$(openssl pkey -in "$3" -pubout | sha256sum)" ] || return 1
  shown="$(openssl x509 -in "$2" -noout -ext subjectAltName)"
  for token in $(printf '%s' "$4" | tr ',' ' '); do
    case "$token" in IP:*) pattern="IP Address:${token#IP:}" ;; *) pattern="DNS:$token" ;; esac
    printf '%s' "$shown" | grep -q "$pattern" || return 1
  done
}

installed_perms() { # <volume> <path> -> succeeds when the owner and mode are already right
  read -r uid gid <<EOT
$(owner_of "$1")
EOT
  [ "$(stat -c '%u:%g:%a' "/vol/$1/$2")" = "$uid:$gid:400" ]
}

leaf() { # <ca> <volume> <cert path> <key path> <comma separated names> <cn>
  ca="$1"; volume="$2"; cert="$3"; key="$4"; names="$5"; cn="$6"
  set -- $(owner_of "$volume")
  uid="$1"; gid="$2"
  dir="/vol/$volume/$(dirname "$cert")"
  mkdir -p "$dir"
  action=kept
  if ! leaf_valid "$ca" "/vol/$volume/$cert" "/vol/$volume/$key" "$names"; then
    if [ -f "/vol/$volume/$cert" ]; then action=renewed; else action=created; fi
    openssl ecparam -name prime256v1 -genkey -noout -out "$W/leaf.key"
    openssl req -new -key "$W/leaf.key" -subj "/CN=$cn" -out "$W/leaf.csr"
    printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\n' "$(san_extension "$names")" > "$W/leaf.ext"
    openssl x509 -req -in "$W/leaf.csr" -CA "$STATE/$ca.pem" -CAkey "$STATE/$ca.key" -set_serial "0x$(openssl rand -hex 16)" \
      -days "$LEAF_DAYS" -sha256 -extfile "$W/leaf.ext" -out "$W/leaf.pem" 2>/dev/null
    chown "$uid:$gid" "$W/leaf.key" "$W/leaf.pem"
    chmod 0400 "$W/leaf.key" "$W/leaf.pem"
    cp -p "$W/leaf.key" "$dir/.tmp-$$-key"
    cp -p "$W/leaf.pem" "$dir/.tmp-$$-cert"
    mv -f "$dir/.tmp-$$-key" "/vol/$volume/$key"
    mv -f "$dir/.tmp-$$-cert" "/vol/$volume/$cert"
    rm -f "$W/leaf.key" "$W/leaf.pem" "$W/leaf.csr" "$W/leaf.ext"
  else
    for path in "$cert" "$key"; do
      if ! installed_perms "$volume" "$path"; then
        chown "$uid:$gid" "/vol/$volume/$path"
        chmod 0400 "/vol/$volume/$path"
        action=repaired
      fi
    done
  fi
  end="$(openssl x509 -in "/vol/$volume/$cert" -noout -enddate | sed 's/^notAfter=//')"
  printf 'leaf %s/%s %s %s\n' "$volume" "$cert" "$action" "$(date -d "$end" +%s)"
}

leaf stack-ca secrets_core http_tls_cert_pem http_tls_key_pem core core
leaf stack-ca secrets_ops_api http_tls_cert_pem http_tls_key_pem ops-api ops-api
leaf stack-ca secrets_web_ssr http_tls_cert_pem http_tls_key_pem web-ssr web-ssr
leaf stack-ca secrets_pg server.crt server.key postgres postgres
leaf stack-ca secrets_valkey tls.crt tls.key valkey valkey
leaf stack-ca secrets_minio certs/public.crt certs/private.key minio minio
if [ "$REHEARSAL" = 1 ]; then
  # Mailpit's TLS is read by the core (name `mailpit`, stack CA) and by the founder's browser on 127.0.0.1
  leaf stack-ca secrets_mailpit tls.crt tls.key "mailpit,localhost,IP:127.0.0.1" mailpit
fi
leaf edge-ca secrets_edge edge_tls_cert.pem edge_tls_key.pem "$EDGE_NAMES" "$DOMAIN"

# ---- the public certificates: no key, readable by everyone
mkdir -p /vol/pki_public
chmod 0755 /vol/pki_public
for ca in stack-ca edge-ca; do
  if ! cmp -s "$STATE/$ca.pem" "/vol/pki_public/$ca.pem"; then
    cp "$STATE/$ca.pem" "/vol/pki_public/$ca.pem"
    echo "public $ca.pem written"
  fi
  chown 0:0 "/vol/pki_public/$ca.pem"
  chmod 0444 "/vol/pki_public/$ca.pem"
done

# ---- directories of every secret volume belong to the service, read and enter only
printf '%s\n' "$OWNERS" | while read -r volume uid gid; do
  [ -n "$volume" ] && [ -d "/vol/$volume" ] || continue
  find "/vol/$volume" -type d | while read -r d; do
    chown "$uid:$gid" "$d"
    chmod 0500 "$d"
  done
done
