import { describe, expect, it } from 'vitest';
import { loadWebSsrConfig, WebSsrConfigError } from '../src/config.js';

/**
 * [P5b-4a ruling 1] `loadWebSsrConfig`: the three origins, the visitor-address header, the stack CA and the profile are required, and anything missing or malformed is a refusal (exit 2) before anything
 * listens. CONTROL for every row: the same environment with the one variable restored passes.
 */
const GOOD = {
  INFRA_PROFILE: 'self-hosted',
  PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu',
  WIKI_API_ORIGIN: 'https://core:8787',
  CLIENT_IP_HEADER: 'x-prom-client-ip',
  NODE_EXTRA_CA_CERTS: '/run/prometheus/pki/stack-ca.pem',
  SECRETS_DIR: '/run/prometheus/secrets',
  HTTP_BIND_ADDRESS: '10.30.0.7',
} as const;

const issuesOf = (env: Record<string, string | undefined>): string[] => {
  try {
    loadWebSsrConfig(env);
    return [];
  } catch (error) {
    if (!(error instanceof WebSsrConfigError)) throw error;
    expect(error.codes).toEqual(['WEB_SSR_CONFIG_INVALID']);
    return [...error.issues];
  }
};

describe('[P5b-4a] loadWebSsrConfig', () => {
  it('CONTROL: a complete environment loads, with the port defaulted and the bind address passed to the listener rules as given', () => {
    expect(loadWebSsrConfig(GOOD)).toEqual({
      profile: 'self-hosted',
      port: 7111,
      siteOrigin: 'https://prometheusedu.eu',
      wikiApiOrigin: 'https://core:8787',
      clientIpHeader: 'x-prom-client-ip',
      secrets: { kind: 'dir', dir: '/run/prometheus/secrets' },
      bindAddress: '10.30.0.7',
    });
  });

  it.each([
    ['INFRA_PROFILE', 'INFRA_PROFILE: required'],
    ['PUBLIC_SITE_ORIGIN', 'PUBLIC_SITE_ORIGIN: required'],
    ['WIKI_API_ORIGIN', 'WIKI_API_ORIGIN: required'],
    ['CLIENT_IP_HEADER', 'CLIENT_IP_HEADER: required'],
    ['NODE_EXTRA_CA_CERTS', 'NODE_EXTRA_CA_CERTS: required'],
    ['SECRETS_DIR', 'SECRETS_DIR: required'],
  ] as const)('%s removed: refused, naming only the variable', (name, issue) => {
    expect(issuesOf({ ...GOOD, [name]: undefined })).toEqual([issue]);
    expect(issuesOf({ ...GOOD, [name]: '  ' })).toEqual([issue]);
  });

  it.each([
    ['a development profile', { INFRA_PROFILE: 'dev-test' }, 'INFRA_PROFILE'],
    ['the placeholder site origin', { PUBLIC_SITE_ORIGIN: 'https://site.invalid' }, 'PUBLIC_SITE_ORIGIN'],
    [
      'another .invalid site origin',
      { PUBLIC_SITE_ORIGIN: 'https://prometheus.invalid' },
      'PUBLIC_SITE_ORIGIN',
    ],
    ['a site origin with a path', { PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu/x' }, 'PUBLIC_SITE_ORIGIN'],
    ['a plain-http wiki API', { WIKI_API_ORIGIN: 'http://core:8787' }, 'WIKI_API_ORIGIN'],
    ['a wiki API with a path', { WIKI_API_ORIGIN: 'https://core:8787/api' }, 'WIKI_API_ORIGIN'],
    ['another client address header', { CLIENT_IP_HEADER: 'x-forwarded-for' }, 'CLIENT_IP_HEADER'],
    ['a relative CA path', { NODE_EXTRA_CA_CERTS: 'stack-ca.pem' }, 'NODE_EXTRA_CA_CERTS'],
    ['a port out of range', { WEB_SSR_HTTP_PORT: '70000' }, 'WEB_SSR_HTTP_PORT'],
    ['a port that is not a number', { WEB_SSR_HTTP_PORT: 'abc' }, 'WEB_SSR_HTTP_PORT'],
  ])('%s is refused', (_label, over, variable) => {
    const issues = issuesOf({ ...GOOD, ...over });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain(variable);
  });

  it('a site origin keeps its port; azure asks for the vault, not a directory; every issue is collected, not only the first', () => {
    expect(
      loadWebSsrConfig({ ...GOOD, PUBLIC_SITE_ORIGIN: 'https://prometheusedu.localhost:9443' }).siteOrigin,
    ).toBe('https://prometheusedu.localhost:9443');
    expect(
      loadWebSsrConfig({
        ...GOOD,
        INFRA_PROFILE: 'azure',
        SECRETS_DIR: undefined,
        AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
        AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
      }).secrets,
    ).toEqual({
      kind: 'key-vault',
      vaultUrl: 'https://kv.vault.azure.net',
      identityClientId: '00000000-0000-4000-8000-000000000001',
    });
    expect(issuesOf({})).toEqual([
      'INFRA_PROFILE: required',
      'PUBLIC_SITE_ORIGIN: required',
      'WIKI_API_ORIGIN: required',
      'CLIENT_IP_HEADER: required',
      'NODE_EXTRA_CA_CERTS: required',
    ]);
  });

  it('a value never appears in an issue', () => {
    const issues = issuesOf({ ...GOOD, WIKI_API_ORIGIN: 'http://secret-host-name:1' }).join(' ');
    expect(issues).not.toContain('secret-host-name');
  });
});
