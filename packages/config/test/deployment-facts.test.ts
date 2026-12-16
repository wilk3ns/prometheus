import { describe, expect, it } from 'vitest';
import {
  assertDeploymentFactsAgree,
  ConfigError,
  findDeploymentFactsMismatches,
  readPartyFacts,
  type DeploymentParty,
  type PartyFacts,
} from '../src/index.js';

/**
 * [P4/P5 ruling s2] DEPLOYMENT_FACTS_MISMATCH: the edge, the core and the ops-api must agree on vendor mode, edge mode and domain. A pure function for the CLI to call before `up`.
 */
const REHEARSAL: PartyFacts = {
  vendorMode: 'rehearsal',
  edgeMode: 'localhost',
  domain: 'prometheusedu.localhost',
  bindAddress: '127.0.0.1',
};
const parties = (
  over: Partial<Record<DeploymentParty, Partial<PartyFacts>>> = {},
): Record<DeploymentParty, PartyFacts> => ({
  edge: { ...REHEARSAL, ...over.edge },
  core: { ...REHEARSAL, ...over.core },
  'ops-api': { ...REHEARSAL, ...over['ops-api'] },
});

describe('[P4/P5 ruling s2] findDeploymentFactsMismatches', () => {
  it('three parties that agree have no mismatch (control)', () => {
    expect(findDeploymentFactsMismatches(parties())).toEqual([]);
    expect(() => assertDeploymentFactsAgree(parties())).not.toThrow();
  });

  it.each<[DeploymentParty, Partial<PartyFacts>, string]>([
    ['edge', { vendorMode: 'live' }, 'vendorMode'],
    ['core', { vendorMode: 'live' }, 'vendorMode'],
    ['ops-api', { vendorMode: 'live' }, 'vendorMode'],
    ['edge', { edgeMode: 'acme' }, 'edgeMode'],
    ['core', { edgeMode: 'cloudflare' }, 'edgeMode'],
    ['ops-api', { edgeMode: 'acme' }, 'edgeMode'],
    ['edge', { domain: 'prometheusedu.eu' }, 'domain'],
    ['core', { domain: 'other.localhost' }, 'domain'],
    ['ops-api', { domain: 'other.localhost' }, 'domain'],
    ['edge', { bindAddress: '0.0.0.0' }, 'bindAddress'],
    ['core', { bindAddress: '' }, 'bindAddress'],
    ['ops-api', { bindAddress: '0.0.0.0' }, 'bindAddress'],
  ])('one service that differs (%s %j) is reported under %s', (who, over, fact) => {
    const found = findDeploymentFactsMismatches(parties({ [who]: over }));
    expect(found.map((m) => m.fact)).toEqual([fact]);
    expect(() => assertDeploymentFactsAgree(parties({ [who]: over }))).toThrow(/DEPLOYMENT_FACTS_MISMATCH/);
  });

  it('every differing fact is named, with what each party has', () => {
    let caught: unknown;
    try {
      assertDeploymentFactsAgree(parties({ core: { vendorMode: 'live', domain: 'x.example' } }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const error = caught as ConfigError;
    expect(error.codes).toEqual(['DEPLOYMENT_FACTS_MISMATCH']);
    expect(error.issues).toHaveLength(2);
    expect(error.issues[0]).toContain('vendorMode: edge=rehearsal, core=live, ops-api=rehearsal');
    expect(error.issues[1]).toContain('domain: edge=prometheusedu.localhost, core=x.example');
  });
});

describe('[P4/P5 ruling s2] readPartyFacts: one party from its own environment', () => {
  const env = {
    VENDOR_MODE: 'rehearsal',
    EDGE_MODE: 'localhost',
    PUBLIC_BASE_DOMAIN: 'PrometheusEdu.localhost.',
    EDGE_BIND_ADDRESS: '127.0.0.1',
  };

  it('reads the four facts, lower-cases the domain and drops a trailing dot', () => {
    expect(readPartyFacts(env)).toEqual(REHEARSAL);
  });

  it('an unstated bind address reads as the empty string, so the party that omits it differs from the one that states it', () => {
    expect(readPartyFacts({ ...env, EDGE_BIND_ADDRESS: undefined }).bindAddress).toBe('');
  });

  it('an unset vendor mode is live, like the loaders', () => {
    expect(readPartyFacts({ ...env, VENDOR_MODE: undefined }).vendorMode).toBe('live');
  });

  it.each([
    [{ EDGE_MODE: undefined }, /EDGE_MODE/],
    [{ EDGE_MODE: 'public' }, /EDGE_MODE/],
    [{ PUBLIC_BASE_DOMAIN: ' ' }, /PUBLIC_BASE_DOMAIN/],
    [{ VENDOR_MODE: 'staging' }, /VENDOR_MODE/],
  ])('a party that states a fact wrongly or not at all cannot be compared: %j', (over, message) => {
    expect(() => readPartyFacts({ ...env, ...over })).toThrow(message);
  });
});
