import { describe, expect, it } from 'vitest';
import { renderCaddyfile } from '../../../deploy/edge/render-caddyfile.mjs';
import { AzureVaultBlobStore } from '../azure/index.js';
import { ACCOUNT_URL, fakeBlobAccount } from './azure-blob-fake.js';

/**
 * [ADR-S-T8-17 decision 7] Two mechanisms give an upload to an Azure account the headers its store needs: the link itself (the sandbox sends them) and the edge (it sets them for a browser, whose contract knows
 * no vendor). They must say the same: what the edge sets on a PUT is what the Azure adapter puts beside a link, without the content type, which the browser sends itself.
 */
const DOMAIN = 'example.com';
const caddyfile = renderCaddyfile({
  profile: 'prod',
  domain: DOMAIN,
  mode: 'localhost',
  headers: { clientIp: 'x-prom-client-ip', country: 'x-prom-country' },
  upstreams: {
    core: 'https://core:8787',
    'ops-api': 'https://ops-api:8788',
    ssr: 'https://web-ssr:7111',
    blob: `${ACCOUNT_URL}:443`,
  },
  tls: { cert: '/tls/cert.pem', key: '/tls/key.pem' },
  upstreamCa: '/tls/ca.pem',
  trustedProxies: [],
  vendorMode: 'live',
  voiceRegion: 'EU',
  runtimeConfigRoot: '/config',
  uploadMaxBytes: 1000,
  blobStore: 'azure-blob',
  roots: { public: '/public', pay: '/pay', app: '/app', ops: '/ops' },
});

/** Every request header a block of the blob site sets for the upstream; `Host` is the address, not a header of the link. */
function setBy(text: string, block: 'put_quarantine' | 'read'): Record<string, string> {
  const site = text.split(`https://blob.${DOMAIN}:8443 {`)[1]?.split('\n}\n')[0] ?? '';
  const body = new RegExp(`\\n(\\t+)handle @${block} \\{\\n([\\s\\S]*?)\\n\\1\\}`).exec(site)?.[2];
  if (body === undefined) throw new Error(`no handle @${block} on the blob site`);
  return Object.fromEntries(
    [...body.matchAll(/^\t+header_up ([^\s-]\S*) (\S+)$/gm)]
      .map(([, name = '', value = '']): [string, string] => [name.toLowerCase(), value])
      .filter(([name]) => name !== 'host'),
  );
}

async function ofTheAdapter(): Promise<Record<string, string>> {
  const store = new AzureVaultBlobStore({
    service: fakeBlobAccount().service,
    publicEndpoint: `https://blob.${DOMAIN}`,
    accountEndpoint: ACCOUNT_URL,
    quarantineBucket: 'quarantine',
    cleanVaultBucket: 'clean-vault',
    exportsBucket: 'exports',
  });
  const { headers } = await store.presignPut({
    bucket: 'quarantine',
    key: 'k',
    ttlSeconds: 60,
    audience: 'CLIENT',
    contentType: 'image/png',
  });
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name !== 'content-type'));
}

describe('[ADR-S-T8-17] the edge and the Azure adapter agree on the headers of an upload', () => {
  it('the edge sets on a PUT exactly what the adapter puts beside a link, and nothing on a read', async () => {
    const adapter = await ofTheAdapter();
    expect(Object.keys(adapter)).not.toEqual([]);
    expect(setBy(caddyfile, 'put_quarantine')).toEqual(adapter);
    expect(setBy(caddyfile, 'read')).toEqual({});
  });

  it.each([
    ['one header more', 'header_up x-ms-blob-type BlockBlob\n\t\t\t\theader_up x-ms-version 1'],
    ['none', ''],
    ['another value', 'header_up x-ms-blob-type PageBlob'],
  ])('FAILING CONTROL: %s at the edge is seen', async (_name, line) => {
    const changed = caddyfile.replace('header_up x-ms-blob-type BlockBlob', line);
    expect(changed).not.toBe(caddyfile);
    expect(setBy(changed, 'put_quarantine')).not.toEqual(await ofTheAdapter());
  });
});
