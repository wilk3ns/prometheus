// The egress rules of the wiki-curator's network namespace (ENG-T8 ADR-06 "Curator egress", amendment A1 M-13, T8 P6-6). PURE: it renders the one `nft -f` file from the three store addresses. No file, no
// process, no network: the sidecar (`curator-net.mjs`) loads what this returns, and the unit test reads it.

export const TABLE = 'prometheus_curator_egress';
/** The named counter of the DNS accept rule (M-13: its volume is logged hourly). */
export const DNS_COUNTER = 'dns_queries';
/** Docker's embedded resolver, inside every namespace on a user-defined network. */
export const DOCKER_DNS = '127.0.0.11';
/** The loopback port that is DROPPED, so that a process in this namespace can tell "the rules are loaded" (a timeout) from "they are not" (an immediate refusal). Nothing listens on it. */
export const GUARD_PORT = 9;

/** What the curator may never reach by address (ADR-06): "this network", private, carrier-grade NAT, loopback (on a real interface), link-local with the cloud metadata address, multicast and reserved. */
export const BLOCKED_RANGES = Object.freeze([
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/3',
]);

/** The one public destination port. The crawl policy refuses an http URL or redirect by name (`RequestGuard`, a development fixture host aside), so nothing it follows needs port 80. */
export const PUBLIC_TCP_PORT = 443;

export const STORE_PORTS = Object.freeze({ postgres: 5432, valkey: 6379, minio: 9000 });

const IPV4 =
  /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;

/** An address goes into the rule file as text, so nothing but a plain IPv4 address may pass. */
function address(name, value) {
  if (typeof value !== 'string' || !IPV4.test(value))
    throw new Error(`curator-net: the ${name} address must be one IPv4 address`);
  return value;
}

/**
 * The complete rule file. ONE file, loaded in ONE transaction: it replaces this table and nothing else (never `flush ruleset`, which would delete the rules Docker keeps in the same namespace for its
 * resolver). `add` before `delete` makes the delete succeed on a first load.
 * @param {{ postgres: string, valkey: string, minio: string }} stores
 */
export function renderRules(stores) {
  const accept = Object.entries(STORE_PORTS).map(
    ([name, port]) => `    ip daddr ${address(name, stores[name])} tcp dport ${String(port)} accept`,
  );
  return [
    `add table inet ${TABLE}`,
    `delete table inet ${TABLE}`,
    `table inet ${TABLE} {`,
    `  counter ${DNS_COUNTER} { }`,
    '  chain output {',
    '    type filter hook output priority filter; policy drop;',
    '',
    '    # the start-window guard comes first: nothing below may accept it',
    `    oifname "lo" tcp dport ${String(GUARD_PORT)} drop`,
    '    meta nfproto ipv6 drop',
    '    ct state established,related accept',
    '',
    "    # Docker's resolver (M-13): port 53 is rewritten to a random port before this chain sees the packet, so the ORIGINAL destination port is matched",
    `    ip daddr ${DOCKER_DNS} meta l4proto { udp, tcp } ct original proto-dst 53 counter name "${DNS_COUNTER}" accept`,
    `    ip daddr ${DOCKER_DNS} drop`,
    '    # the rest of loopback stays open: the crawler browser proxies every connection of its own to a local black hole',
    '    oifname "lo" accept',
    "    # Docker forwards a query to its upstream resolver from a socket INSIDE this namespace when that resolver is not the host's loopback (the usual case on a Linux engine). That socket belongs to root;",
    '    # the curator runs as uid 10012 with no capability and cannot open one',
    '    meta skuid 0 meta l4proto { udp, tcp } th dport 53 accept',
    '',
    '    # the three stores, by their fixed addresses',
    ...accept,
    '',
    `    ip daddr { ${BLOCKED_RANGES.join(', ')} } drop`,
    '    meta l4proto udp drop',
    `    tcp dport ${String(PUBLIC_TCP_PORT)} accept`,
    '    counter drop',
    '  }',
    '}',
    '',
  ].join('\n');
}
