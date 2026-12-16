#!/bin/sh
# Throwaway smoke support (T8 P5b-4b), NOT the founder's init (P5c). Runs as root in a container with NO network, on the image the stack already uses for Postgres (openssl 3 is in it), with:
#   /in           the staging directory, read-only: one sub-directory per secret volume (secret files only, made by stage-secrets.mjs)
#   /vol/<name>   each named volume of the stack, read-write
# It issues two throwaway PKIs (the stack CA for the internal TLS, and a name-constrained edge CA for the browser-facing certificate), installs every file with the owner and mode the service needs, and
# prints one line per installed file. Nothing here is a real credential; the CA keys live only in this container's /tmp and vanish with it (A1 M-8: no service volume holds a CA key).
set -eu
umask 077
DOMAIN="${PUBLIC_BASE_DOMAIN:-prometheusedu.localhost}"
W=/tmp/pki
mkdir -p "$W"
cd "$W"

ca() { # <name> <subject> <extra x509 extension line or empty>
  openssl ecparam -name prime256v1 -genkey -noout -out "$1.key"
  printf 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n%s\n' "$3" > "$1.ext"
  openssl req -x509 -new -key "$1.key" -sha256 -days 3650 -subj "$2" -out "$1.pem" -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" ${3:+-addext "$3"}
}

leaf() { # <ca> <name> <comma separated DNS names> <days>
  openssl ecparam -name prime256v1 -genkey -noout -out "$2.key"
  openssl req -new -key "$2.key" -subj "/CN=$2" -out "$2.csr"
  san=$(printf '%s' "$3" | sed 's/[^,][^,]*/DNS:&/g')
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\n' "$san" > "$2.ext"
  openssl x509 -req -in "$2.csr" -CA "$1.pem" -CAkey "$1.key" -CAcreateserial -days "$4" -sha256 -extfile "$2.ext" -out "$2.pem" 2>/dev/null
}

ca stack-ca "/CN=prometheus smoke stack CA" ""
ca edge-ca "/CN=prometheus smoke edge CA" "nameConstraints=critical,permitted;DNS:$DOMAIN"
for s in core ops-api web-ssr postgres valkey minio mailpit; do leaf stack-ca "$s" "$s" 397; done
leaf edge-ca edge "$DOMAIN,app.$DOMAIN,pay.$DOMAIN,ops.$DOMAIN,hooks.$DOMAIN,blob.$DOMAIN,www.$DOMAIN" 397

install_file() { # <volume> <relative path> <source> <uid> <gid> <mode>
  dest="/vol/$1/$2"
  mkdir -p "$(dirname "$dest")"
  cp "$3" "$dest"
  chown "$4:$5" "$dest"
  chmod "$6" "$dest"
  printf 'file %s/%s %s %s:%s\n' "$1" "$2" "$6" "$4" "$5"
}
seal_dir() { # <volume> <uid> <gid>: the volume root and every directory in it belong to the service and are read and enter only
  find "/vol/$1" -type d | while read -r d; do chown "$2:$3" "$d"; chmod 0500 "$d"; done
}

# 1. the staged secret files, each 0400 with the service's own uid
copy_staged() { # <volume> <uid> <gid>
  if [ -d "/in/$1" ]; then
    (cd "/in/$1" && find . -type f | sed 's|^\./||') | while read -r f; do install_file "$1" "$f" "/in/$1/$f" "$2" "$3" 0400; done
  fi
}
copy_staged secrets_core 10010 10010
copy_staged secrets_ops_api 10011 10011
copy_staged secrets_migrate 10014 10014
copy_staged secrets_pg 999 999
copy_staged secrets_valkey 999 1000
copy_staged secrets_minio 65532 65532

# 2. the listener leaves (http_tls_cert_pem / http_tls_key_pem are the names the secrets reader serves) and the data plane's
for pair in "core 10010" "ops-api 10011" "web-ssr 10015"; do
  set -- $pair
  case "$1" in core) v=secrets_core;; ops-api) v=secrets_ops_api;; web-ssr) v=secrets_web_ssr;; esac
  install_file "$v" http_tls_cert_pem "$W/$1.pem" "$2" "$2" 0400
  install_file "$v" http_tls_key_pem "$W/$1.key" "$2" "$2" 0400
done
install_file secrets_pg server.crt "$W/postgres.pem" 999 999 0400
install_file secrets_pg server.key "$W/postgres.key" 999 999 0400
install_file secrets_valkey tls.crt "$W/valkey.pem" 999 1000 0400
install_file secrets_valkey tls.key "$W/valkey.key" 999 1000 0400
install_file secrets_minio certs/public.crt "$W/minio.pem" 65532 65532 0400
install_file secrets_minio certs/private.key "$W/minio.key" 65532 65532 0400
install_file secrets_mailpit tls.crt "$W/mailpit.pem" 65532 65532 0400
install_file secrets_mailpit tls.key "$W/mailpit.key" 65532 65532 0400
install_file secrets_edge edge_tls_cert.pem "$W/edge.pem" 10013 10013 0400
install_file secrets_edge edge_tls_key.pem "$W/edge.key" 10013 10013 0400

seal_dir secrets_core 10010 10010
seal_dir secrets_ops_api 10011 10011
seal_dir secrets_migrate 10014 10014
seal_dir secrets_web_ssr 10015 10015
seal_dir secrets_pg 999 999
seal_dir secrets_valkey 999 1000
seal_dir secrets_minio 65532 65532
seal_dir secrets_mailpit 65532 65532
seal_dir secrets_edge 10013 10013

# 3. the public certificates: no key
install_file pki_public stack-ca.pem "$W/stack-ca.pem" 0 0 0444
install_file pki_public edge-ca.pem "$W/edge-ca.pem" 0 0 0444
chmod 0755 /vol/pki_public

# 4. the writable volumes' roots belong to their service
chown 10013:10013 /vol/caddy_data
chmod 0700 /vol/caddy_data
printf 'dir caddy_data 0700 10013:10013\n'
