import { describe, expect, it } from 'vitest';
import type { AllowlistEntry } from '@prometheus/contracts';
import { DomainAllowlist } from '../src/crawler/allowlist.js';
import { fixtureAllowlistEntry } from './support/fixtures.js';

/**
 * [T6 M-C2b][COMM-ARCH-T6-OPTION-B section 2.1, G8][guardrails: a deactivated host is denied by the crawler, also under an active wildcard parent] the crawler's
 * matcher loads deactivated rows and the most specific entry decides.
 */
const url = (host: string): URL => new URL(`https://${host}/x`);
const entry = (host: string, extra: Partial<AllowlistEntry> = {}): AllowlistEntry =>
  fixtureAllowlistEntry(host, extra);

describe('[T6-M-C2b][G8] DomainAllowlist: active = false', () => {
  const parent = entry('pw.edu.pl', { allow_subdomains: true });

  it('CONTROL: every active entry matches as before (the apex, a subdomain under the wildcard parent, the exact child)', () => {
    const list = new DomainAllowlist([parent, entry('irk.pw.edu.pl', { allow_subdomains: false })]);
    expect(list.allows(url('pw.edu.pl'))).toBe(true);
    expect(list.allows(url('x.pw.edu.pl'))).toBe(true);
    expect(list.allows(url('irk.pw.edu.pl'))).toBe(true);
  });

  it('disabling irk.pw.edu.pl blocks it while pw.edu.pl and its other subdomains stay allowed', () => {
    const list = new DomainAllowlist([
      parent,
      entry('irk.pw.edu.pl', { allow_subdomains: false, active: false }),
    ]);
    expect(list.allows(url('irk.pw.edu.pl'))).toBe(false);
    expect(list.match('irk.pw.edu.pl')).toBeUndefined();
    expect(list.allows(url('pw.edu.pl'))).toBe(true);
    expect(list.allows(url('x.pw.edu.pl'))).toBe(true);
  });

  it('a deactivated entry denies what is under it, with or without allow_subdomains', () => {
    for (const allow_subdomains of [true, false]) {
      const list = new DomainAllowlist([parent, entry('irk.pw.edu.pl', { allow_subdomains, active: false })]);
      expect(list.allows(url('a.irk.pw.edu.pl')), String(allow_subdomains)).toBe(false);
    }
  });

  it('a deactivated parent denies the apex and every subdomain', () => {
    const list = new DomainAllowlist([entry('pw.edu.pl', { allow_subdomains: true, active: false })]);
    for (const h of ['pw.edu.pl', 'x.pw.edu.pl', 'a.b.pw.edu.pl']) expect(list.allows(url(h)), h).toBe(false);
  });

  it('an entry with no `active` key is active (the seed files carry none)', () => {
    expect(new DomainAllowlist([entry('pw.edu.pl')]).allows(url('pw.edu.pl'))).toBe(true);
  });

  it('survives the worker boundary: the snapshot keeps the deactivated entry', () => {
    const list = new DomainAllowlist([parent, entry('irk.pw.edu.pl', { active: false })]);
    expect(DomainAllowlist.fromSnapshot(list.snapshot()).allows(url('irk.pw.edu.pl'))).toBe(false);
  });
});
