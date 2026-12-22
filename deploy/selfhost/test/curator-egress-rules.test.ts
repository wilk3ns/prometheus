// [ENG-T8 ADR-06, A1 M-13, C31] the text of the curator's rule file and how it is wired. What the rules DO is proved in containers by `curator-egress.docker.test.ts`.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GUARD_PORT } from '../../../apps/wiki-curator/src/ops/egress-isolation.js';
import {
  BLOCKED_RANGES,
  GUARD_PORT as SIDECAR_GUARD_PORT,
  TABLE,
  renderRules,
} from '../../images/curator-net/egress-rules.mjs';

const STORES = { postgres: '172.29.40.2', valkey: '172.29.40.3', minio: '172.29.40.4' };
const rules = renderRules(STORES);
const lines = rules.split('\n').map((line) => line.trim());
const at = (line: string): number => {
  const index = lines.indexOf(line);
  expect(index, line).toBeGreaterThanOrEqual(0);
  return index;
};

describe('[ENG-T8 C31] the one rule file', () => {
  it('replaces its own table only, in one file: never flush ruleset (Docker keeps its resolver rules there)', () => {
    expect(lines.slice(0, 2)).toEqual([`add table inet ${TABLE}`, `delete table inet ${TABLE}`]);
    expect(rules).not.toMatch(/flush/);
  });

  it('the guard port is dropped before anything accepts, and it is the port the curator probes', () => {
    expect(SIDECAR_GUARD_PORT).toBe(GUARD_PORT);
    const guard = at(`oifname "lo" tcp dport ${String(GUARD_PORT)} drop`);
    for (const [index, line] of lines.entries())
      if (/ accept$/.test(line)) expect(index).toBeGreaterThan(guard);
  });

  it('policy drop; IPv6 dropped; DNS to the resolver by ORIGINAL port and everything else to it dropped before loopback is opened', () => {
    at('type filter hook output priority filter; policy drop;');
    expect(at('meta nfproto ipv6 drop')).toBeLessThan(at('ct state established,related accept'));
    const dns = at(
      'ip daddr 127.0.0.11 meta l4proto { udp, tcp } ct original proto-dst 53 counter name "dns_queries" accept',
    );
    const rest = at('ip daddr 127.0.0.11 drop');
    expect(dns).toBeLessThan(rest);
    expect(rest).toBeLessThan(at('oifname "lo" accept'));
  });

  it('the stores are accepted by address and port before the private ranges are dropped; public TCP 443 is the only other way out', () => {
    const blocked = at(`ip daddr { ${BLOCKED_RANGES.join(', ')} } drop`);
    for (const line of [
      'ip daddr 172.29.40.2 tcp dport 5432 accept',
      'ip daddr 172.29.40.3 tcp dport 6379 accept',
      'ip daddr 172.29.40.4 tcp dport 9000 accept',
    ])
      expect(at(line)).toBeLessThan(blocked);
    expect(at('meta l4proto udp drop')).toBeGreaterThan(blocked);
    expect(at('tcp dport 443 accept')).toBeGreaterThan(at('meta l4proto udp drop'));
    expect(lines.filter((line) => / accept$/.test(line))).toHaveLength(8);
    for (const range of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10'])
      expect(BLOCKED_RANGES).toContain(range);
  });

  it('CONTROL: an address that is not one plain IPv4 address never reaches the rule file', () => {
    for (const bad of [
      undefined,
      '',
      'postgres',
      '10.0.0.0/8',
      '1.2.3.4 accept',
      '172.29.40.2\n accept',
      '::1',
    ])
      expect(() => renderRules({ ...STORES, minio: bad as string })).toThrow(/minio address/);
  });

  it('only the sidecar is given NET_ADMIN in the definition', () => {
    const compose = readFileSync(fileURLToPath(new URL('../compose.yaml', import.meta.url)), 'utf8');
    expect(compose.match(/^\s*cap_add:.*$/gm)).toEqual(['    cap_add: [NET_ADMIN]']);
  });
});
