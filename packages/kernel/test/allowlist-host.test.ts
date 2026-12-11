import { describe, expect, it } from 'vitest';
import { SHARED_HOSTING_SUFFIXES, validateAllowlistHost, type AllowlistHostRefusal } from '../src/index.js';

/**
 * [T6 M-C2b][COMM-ARCH-T6-OPTION-B section 3.2 item 1, G8][guardrails: SSRF reach of the crawler, phishing links to students] the host a founder may allow-list:
 * registrable, ASCII, not an address, not reserved, not a public suffix, not ours, not shared hosting. Every refusal has a row, and the accepted rows are
 * the controls that keep the policy from refusing everything.
 */
const OPTIONS = { publicBaseDomain: 'prometheus.example.org' } as const;
const refused = (host: string, options = OPTIONS): AllowlistHostRefusal | undefined => {
  const v = validateAllowlistHost(host, options);
  return v.ok ? undefined : v.code;
};

describe('[T6-M-C2b][G8] validateAllowlistHost', () => {
  it.each([
    'pw.edu.pl',
    'irk.pw.edu.pl',
    'polimi.it',
    'tum.de',
    'elte.hu',
    'itu.edu.tr',
    'xn--bcher-kva.de',
    'uni.pl',
  ])('CONTROL: %s is accepted as it is', (host) => {
    expect(validateAllowlistHost(host, OPTIONS)).toEqual({ ok: true, host });
  });

  it.each<[string, AllowlistHostRefusal]>([
    ['', 'HOST_SYNTAX'],
    ['https://pw.edu.pl', 'HOST_SYNTAX'],
    ['pw.edu.pl/path', 'HOST_SYNTAX'],
    ['user@pw.edu.pl', 'HOST_SYNTAX'],
    ['pw.edu.pl:8080', 'HOST_SYNTAX'],
    ['a b.pl', 'HOST_SYNTAX'],
    ['-pw.edu.pl', 'HOST_SYNTAX'],
    ['pw..edu.pl', 'HOST_SYNTAX'],
    ['pw.edu.p1', 'HOST_SYNTAX'],
    ['Pw.Edu.Pl', 'HOST_NOT_NORMALISED'],
    ['pw.edu.pl.', 'HOST_NOT_NORMALISED'], // [review C1 L-2] a trailing dot is a second spelling of the same name
    ['evil.com.', 'HOST_NOT_NORMALISED'],
    ['bücher.de', 'HOST_NOT_NORMALISED'],
    ['localhost', 'HOST_SINGLE_LABEL'],
    ['pl', 'HOST_SINGLE_LABEL'],
    ['127.0.0.1', 'HOST_IP_LITERAL'],
    ['10.0.0.1', 'HOST_IP_LITERAL'],
    ['0x7f.1', 'HOST_IP_LITERAL'],
    ['[::1]', 'HOST_SYNTAX'],
    ['a.localhost', 'HOST_RESERVED_NAME'],
    ['printer.local', 'HOST_RESERVED_NAME'],
    ['db.internal', 'HOST_RESERVED_NAME'],
    ['1.0.0.127.in-addr.arpa', 'HOST_RESERVED_NAME'],
    ['hidden.onion', 'HOST_RESERVED_NAME'],
    ['x.invalid', 'HOST_RESERVED_NAME'],
    ['x.test', 'HOST_RESERVED_NAME'],
    ['x.example', 'HOST_RESERVED_NAME'],
    ['edu.pl', 'HOST_PUBLIC_SUFFIX'],
    ['com.tr', 'HOST_PUBLIC_SUFFIX'],
    ['gov.it', 'HOST_PUBLIC_SUFFIX'],
    ['mi.it', 'HOST_PUBLIC_SUFFIX'],
    ['co.hu', 'HOST_PUBLIC_SUFFIX'],
    ['prometheus.example.org', 'HOST_OWN_DOMAIN'],
    ['ops.prometheus.example.org', 'HOST_OWN_DOMAIN'],
  ])('%s is refused (%s)', (host, code) => {
    expect(refused(host)).toBe(code);
  });

  it.each(SHARED_HOSTING_SUFFIXES)(
    'the shared hosting suffix %s, and a tenant under it, are refused',
    (suffix) => {
      expect(refused(suffix)).toBe('HOST_SHARED_HOSTING');
      expect(refused(`tenant.${suffix}`)).toBe('HOST_SHARED_HOSTING');
      expect(refused(`a.b.${suffix}`)).toBe('HOST_SHARED_HOSTING');
    },
  );

  it('a name that merely ends in the same letters as a shared suffix is not one (the match is on a label boundary)', () => {
    expect(refused('notgithub.io')).toBeUndefined();
    expect(refused('mygithub.io')).toBeUndefined();
    expect(refused('evilprometheus.example.org')).toBeUndefined();
  });

  it('a fixture host (local profile only) skips the registrable-name rules, and nothing else is exempt', () => {
    const local = { ...OPTIONS, fixtureHosts: ['localhost', 'fixture-sites'] };
    expect(validateAllowlistHost('localhost', local)).toEqual({ ok: true, host: 'localhost' });
    expect(validateAllowlistHost('fixture-sites', local)).toEqual({ ok: true, host: 'fixture-sites' });
    expect(refused('localhost2', local)).toBe('HOST_SINGLE_LABEL');
    expect(refused('127.0.0.1', local)).toBe('HOST_IP_LITERAL');
    // without the exemption the same names are refused (the control the exemption is measured against)
    expect(refused('localhost')).toBe('HOST_SINGLE_LABEL');
    expect(refused('fixture-sites')).toBe('HOST_SINGLE_LABEL');
  });
});
