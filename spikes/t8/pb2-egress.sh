#!/usr/bin/env bash
# T8 P1a probe PB-2 (SPIKE CODE, never imported by production): can a sidecar network namespace on Docker Desktop
# enforce the curator egress rules of ADR-S-T8-06, including DNS through Docker's embedded resolver (the `ct original` rule)?
# Every container and the network are named prometheus-probe-pb2*, and are removed by exact name at the end.
set -u
export MSYS_NO_PATHCONV=1
NET=prometheus-probe-pb2
SC=prometheus-probe-pb2-net
CL=prometheus-probe-pb2-client
PG=prometheus-probe-pb2-pg
LAN=prometheus-probe-pb2-lan
IMG=node:24-alpine
PGIP=172.29.99.10
LANIP=172.29.99.20
RESULTS=()

rm_all() { docker rm -f "$SC" "$CL" "$PG" "$LAN" "${SC}-ctl" "${CL}-ctl" >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1; }
check() { # name, expected (0 = succeeds, 1 = fails), then the command run in the client
  local name=$1 expect=$2 client=$3; shift 3
  docker exec "$client" sh -c "$*" >/dev/null 2>&1
  local rc=$?; local got=1; [ $rc -eq 0 ] && got=0
  local verdict=FAIL; [ "$got" = "$expect" ] && verdict=PASS
  RESULTS+=("$verdict  $name (expected $([ "$expect" = 0 ] && echo allow || echo block), got $([ "$got" = 0 ] && echo allowed || echo blocked))")
}

rules() { # $1 = dns rule flavour: ctoriginal | naive | none
  local dns
  case $1 in
    ctoriginal) dns='ip daddr 127.0.0.11 meta l4proto { udp, tcp } ct original proto-dst 53 accept' ;;
    naive) dns='ip daddr 127.0.0.11 meta l4proto { udp, tcp } th dport 53 accept' ;;
  esac
  cat <<RULES
# NEVER `flush ruleset`: it also deletes Docker's own nat table (the DNAT of 127.0.0.11:53 to the resolver's random port)
add table inet pb2
delete table inet pb2
table inet pb2 {
  chain output {
    type filter hook output priority 0; policy drop;
    meta nfproto ipv6 drop
    ct state established,related accept
    ${dns:-}
    ip daddr 127.0.0.11 drop
    ip daddr $PGIP tcp dport 5432 accept
    ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 224.0.0.0/3, 0.0.0.0/8 } drop
    meta l4proto udp drop
    tcp dport { 80, 443 } accept
    drop
  }
}
RULES
}

start_stack() { # $1 = suffix, $2 = flavour
  docker run -d --name "${SC}$1" --network "$NET" --cap-add NET_ADMIN "$IMG" sh -c 'sleep infinity' >/dev/null
  docker exec "${SC}$1" apk add --no-cache nftables 2>&1 | tail -2 | sed 's/^/  apk: /'
  docker exec "${SC}$1" sh -c 'nft --version'
  if [ "$2" != none ]; then
    rules "$2" | docker exec -i "${SC}$1" sh -c 'cat > /rules.nft && nft -f /rules.nft' || echo "  nft apply FAILED ($2)"
  fi
  docker run -d --name "${CL}$1" --network "container:${SC}$1" "$IMG" sh -c 'sleep infinity' >/dev/null
}

suite() { # $1 = suffix, $2 = label
  local c="${CL}$1" l=$2
  check "$l DNS resolves a public name" 0 "$c" 'nslookup example.com'
  check "$l public TCP 443 reachable" 0 "$c" 'wget -q -T 6 -O /dev/null https://example.com'
  check "$l postgres $PGIP:5432 reachable" 0 "$c" "nc -w 3 -z $PGIP 5432"
  check "$l RFC1918 neighbour $LANIP:9999 blocked" 1 "$c" "nc -w 3 -z $LANIP 9999"
  check "$l IMDS 169.254.169.254:80 blocked" 1 "$c" 'nc -w 3 -z 169.254.169.254 80'
  check "$l UDP DNS to 1.1.1.1 blocked" 1 "$c" 'nslookup example.com 1.1.1.1'
}

rm_all
docker network create --subnet 172.29.99.0/24 "$NET" >/dev/null || exit 2
docker run -d --name "$PG" --network "$NET" --ip "$PGIP" "$IMG" node -e "require('net').createServer(s=>s.end()).listen(5432)" >/dev/null
docker run -d --name "$LAN" --network "$NET" --ip "$LANIP" "$IMG" node -e "require('net').createServer(s=>s.end()).listen(9999)" >/dev/null
sleep 2

echo "== enforced stack (ct original DNS rule) =="
start_stack "" ctoriginal
suite "" "[rules]"
check "[rules] client has no CAP_NET_ADMIN (cannot add a link)" 1 "$CL" 'ip link add dummy0 type dummy'
docker restart "$CL" >/dev/null; sleep 2
check "[rules] after client restart: RFC1918 neighbour still blocked" 1 "$CL" "nc -w 3 -z $LANIP 9999"
check "[rules] after client restart: IMDS still blocked" 1 "$CL" 'nc -w 3 -z 169.254.169.254 80'
check "[rules] after client restart: postgres still reachable" 0 "$CL" "nc -w 3 -z $PGIP 5432"
check "[rules] after client restart: DNS still resolves" 0 "$CL" 'nslookup example.com'
docker exec "$SC" nft list ruleset | grep -c 'ct original' | sed 's/^/  ruleset lines with ct original: /'

echo "== failing control A: same rules, DNS accepted on a plain dport 53 match (no ct original) =="
docker rm -f "$CL" "$SC" >/dev/null 2>&1
start_stack "" naive
check "[naive DNS rule] DNS must NOT resolve (control)" 1 "$CL" 'nslookup example.com'

echo "== failing control B: no rules at all =="
docker rm -f "$CL" "$SC" >/dev/null 2>&1
start_stack "-ctl" none
check "[no rules] RFC1918 neighbour reachable (control)" 0 "${CL}-ctl" "nc -w 3 -z $LANIP 9999"

echo "== RESULTS =="
printf '%s\n' "${RESULTS[@]}"
rm_all
echo "== cleanup: remaining probe containers =="
docker ps -a --filter name=prometheus-probe-pb2 --format '{{.Names}}'
FAILS=$(printf '%s\n' "${RESULTS[@]}" | grep -c '^FAIL')
echo "FAILS=$FAILS"
exit "$FAILS"
