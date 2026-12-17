#!/usr/bin/env bash
# Runs PB-3 against a throwaway TLS-only Postgres (container prometheus-probe-pb3-pg, bound to 127.0.0.1 only).
set -u
export MSYS_NO_PATHCONV=1
NAME=prometheus-probe-pb3-pg
OUT=${1:?output directory for the two CA files}
PORT=55433
PW=probe_$(date +%s)
docker rm -f "$NAME" >/dev/null 2>&1
mkdir -p "$OUT"
docker run -d --name "$NAME" -e POSTGRES_PASSWORD="$PW" -p 127.0.0.1:$PORT:5432 pgvector/pgvector:pg17 sh -c '
set -e
d=/etc/pb3-tls; mkdir -p $d; cd $d
mkca() { openssl ecparam -name prime256v1 -genkey -noout -out $1.key; openssl req -x509 -new -key $1.key -sha256 -days 30 -subj "/CN=$1" -out $1.pem; }
mkca goodca; mkca wrongca
openssl ecparam -name prime256v1 -genkey -noout -out server.key
openssl req -new -key server.key -subj "/CN=localhost" -out server.csr
printf "subjectAltName=DNS:localhost,IP:127.0.0.1\n" > san.ext
openssl x509 -req -in server.csr -CA goodca.pem -CAkey goodca.key -CAcreateserial -days 30 -sha256 -extfile san.ext -out server.pem
chown postgres:postgres server.key server.pem; chmod 600 server.key
exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=$d/server.pem -c ssl_key_file=$d/server.key
' >/dev/null
for i in $(seq 1 40); do docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break; sleep 1; done
sleep 2
docker cp "$NAME":/etc/pb3-tls/goodca.pem "$OUT/goodca.pem"
docker cp "$NAME":/etc/pb3-tls/wrongca.pem "$OUT/wrongca.pem"
docker exec "$NAME" psql -U postgres -h 127.0.0.1 -c 'CREATE DATABASE pb3_dbos' >/dev/null
echo "postgres ssl: $(docker exec -e PGPASSWORD="$PW" "$NAME" psql -U postgres -h 127.0.0.1 -Atc 'SHOW ssl')"
node "$(dirname "$0")/pb3-dbos-sslrootcert.mjs" "$OUT/goodca.pem" "$OUT/wrongca.pem" 127.0.0.1 $PORT "$PW"
rc=$?
docker rm -f "$NAME" >/dev/null 2>&1
echo "remaining: $(docker ps -a --filter name=prometheus-probe-pb3 --format '{{.Names}}')"
exit $rc
