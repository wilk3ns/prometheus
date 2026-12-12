import { describe, expect, it } from 'vitest';
import { OfficialHosts } from '../src/composition/official-hosts.js';
import { ClaimReplyGuard } from '../src/modules/intake/infra/claim-reply-guard.js';

const rows = [{ host: 'polimi.it', allowSubdomains: true }];
const guard = (now = () => 0, ttlMs = 60_000) =>
  new ClaimReplyGuard(
    new OfficialHosts(
      { active: () => Promise.resolve(rows), deactivated: () => Promise.resolve([]) },
      'prometheus.test',
      now,
      ttlMs,
    ),
  );

/**
 * [T6-M-B1][TC-19 F-13][guardrails: T3 MEDIUM-7 reply filter, now the shared claim validator] the T3 `reply-filter` cases, ported verbatim and run
 * through the intake port (INTAKE mode, facts = EMPTY): same verdicts, same reasons. `reply-filter.ts` is deleted.
 */
describe('[T6-M-B1][F-13] intake reply guard (the T3 reply-filter tests, unchanged in substance)', () => {
  it('[MEDIUM-7] chat replies with foreign links, money amounts or dates are withheld', async () => {
    const g = guard();
    expect(await g.screen('Which field did you study?')).toEqual({ ok: true });
    expect(await g.screen('See https://www.polimi.it/en/international for details.')).toEqual({ ok: true });
    expect(await g.screen('Apply at https://cheap-agency.example.com now')).toMatchObject({ reason: 'URL' });
    expect(await g.screen('Tuition is only €3,943 per year!')).toMatchObject({ reason: 'MONEY' });
    expect(await g.screen('The fee is 3943 EUR.')).toMatchObject({ reason: 'MONEY' });
    expect(await g.screen('The deadline is 15 July.')).toMatchObject({ reason: 'DATE' });
    expect(await g.screen('Deadline 2027-07-15')).toMatchObject({ reason: 'DATE' });
  });

  it('the product own domain and its subdomains are allowed; a lookalike is not', async () => {
    const g = guard();
    expect(await g.screen('Open https://app.prometheus.test/profile')).toEqual({ ok: true });
    expect(await g.screen('Open https://prometheus.test.evil.com/profile')).toMatchObject({ reason: 'URL' });
  });

  it('guarantees and credential requests are withheld on the intake chat too', async () => {
    const g = guard();
    expect(await g.screen('We guarantee you a place.')).toMatchObject({ reason: 'GUARANTEE' });
    expect(await g.screen('Please send me your password.')).toMatchObject({ reason: 'CREDENTIAL' });
  });

  it('OfficialHosts caches the allowlist for its TTL and reloads after it', async () => {
    let loads = 0;
    let t = 0;
    const hosts = new OfficialHosts(
      {
        active: () => {
          loads += 1;
          return Promise.resolve(rows);
        },
        deactivated: () => Promise.resolve([]),
      },
      'prometheus.test',
      () => t,
      1_000,
    );
    await hosts.allowHosts();
    await hosts.allowHosts();
    expect(loads).toBe(1);
    t = 1_500;
    await hosts.allowHosts();
    expect(loads).toBe(2);
    expect([...(await hosts.allowHosts())].sort()).toEqual([
      '*.polimi.it',
      '*.prometheus.test',
      'polimi.it',
      'prometheus.test',
    ]);
  });
});

/**
 * [T6 M-C2b][COMM-ARCH-T6-OPTION-B sections 2.1 and 4 (G8)][guardrails: counselor / intake URL post-validators refuse a deactivated host at once] the most
 * specific entry decides, and the deactivated hosts are read without a cache.
 */
describe('[T6-M-C2b][G8] a deactivated allow-list host is refused by the intake guard at once, under an active wildcard parent too', () => {
  const state = { active: [{ host: 'pw.edu.pl', allowSubdomains: true }], deactivated: [] as string[] };
  let activeLoads = 0;
  const hosts = new OfficialHosts(
    {
      active: () => {
        activeLoads += 1;
        return Promise.resolve(state.active);
      },
      deactivated: () => Promise.resolve(state.deactivated),
    },
    'prometheus.test',
    () => 0,
    60_000,
  );
  const g = new ClaimReplyGuard(hosts);

  it('CONTROL: before the switch-off the apex, a subdomain and the one to be disabled are all linkable', async () => {
    expect(
      await g.screen('See https://pw.edu.pl/a and https://irk.pw.edu.pl/b and https://x.pw.edu.pl/c'),
    ).toEqual({
      ok: true,
    });
  });

  it('switching irk.pw.edu.pl off refuses it (and what is under it) on the very next reply, although the cached allow set still holds *.pw.edu.pl', async () => {
    const loadsBefore = activeLoads;
    state.deactivated = ['irk.pw.edu.pl'];
    expect(await g.screen('See https://irk.pw.edu.pl/b')).toMatchObject({ reason: 'URL' });
    expect(await g.screen('See https://a.irk.pw.edu.pl/b')).toMatchObject({ reason: 'URL' });
    expect(await g.screen('see irk.pw.edu.pl')).toMatchObject({ reason: 'URL' });
    // the siblings and the parent stay linkable, and the allow set was NOT reloaded (the denial did not wait for the cache)
    expect(await g.screen('See https://x.pw.edu.pl/c and https://pw.edu.pl/a')).toEqual({ ok: true });
    expect(activeLoads).toBe(loadsBefore);
  });

  it('a deactivated parent refuses everything under it, a more specific allowed child does not exist to override it', async () => {
    state.deactivated = ['pw.edu.pl'];
    expect(await g.screen('See https://pw.edu.pl/a')).toMatchObject({ reason: 'URL' });
    expect(await g.screen('See https://www.pw.edu.pl/a')).toMatchObject({ reason: 'URL' });
    expect(await g.screen('See https://x.pw.edu.pl/c')).toMatchObject({ reason: 'URL' });
  });

  it('CONTROL: with nothing deactivated again the same links pass (the denial is the deactivation, not a side effect)', async () => {
    state.deactivated = [];
    expect(await g.screen('See https://irk.pw.edu.pl/b and https://pw.edu.pl/a')).toEqual({ ok: true });
  });
});
