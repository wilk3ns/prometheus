import { isAbsolute } from 'node:path';
import { EDGE_CLIENT_IP_HEADER, type SecretsLocation } from '@prometheus/contracts';
import { originsFromSite } from '@prometheus/runtime-config';
import { BootRefusal, type BindProfile } from '@prometheus/serve';

/** The web-ssr process's configuration was missing or wrong: the process refuses to start (exit 2). Messages name variables, never values. */
export class WebSsrConfigError extends BootRefusal {
  override readonly name = 'WebSsrConfigError';
  constructor(issues: readonly string[]) {
    super(['WEB_SSR_CONFIG_INVALID'], issues);
  }
}

export interface WebSsrConfig {
  readonly profile: BindProfile;
  readonly port: number;
  /** The apex origin, including its port when it is not 443 (`PUBLIC_SITE_ORIGIN`). */
  readonly siteOrigin: string;
  /** core's public wiki API, https only (`WIKI_API_ORIGIN`). */
  readonly wikiApiOrigin: string;
  readonly clientIpHeader: typeof EDGE_CLIENT_IP_HEADER;
  /** Where the process's one secret, its TLS key (and its certificate), lives. */
  readonly secrets: SecretsLocation;
  /** `HTTP_BIND_ADDRESS` as given; the listener rules judge it. */
  readonly bindAddress: string | undefined;
}

type Env = Readonly<Record<string, string | undefined>>;

const HTTPS_ORIGIN = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/;
const DEFAULT_PORT = 7111;

/**
 * The environment of the web-ssr image (ruling P5b-4a): the SSR renders the public wiki from core's public API and holds no API credential, so everything it is given is a name or an address.
 * There is no default for the three origins and no development profile: a variable that is missing or malformed ends the process with exit 2 before anything listens. The bundle reads
 * `PUBLIC_SITE_ORIGIN`, `WIKI_API_ORIGIN` and `CLIENT_IP_HEADER` from the process environment itself at run time; this loader proves they are valid first.
 */
export function loadWebSsrConfig(env: Env): WebSsrConfig {
  const issues: string[] = [];
  const need = (name: string): string | undefined => {
    const value = env[name];
    if (value === undefined || value.trim() === '') {
      issues.push(`${name}: required`);
      return undefined;
    }
    return value;
  };

  const profile = need('INFRA_PROFILE');
  if (profile !== undefined && profile !== 'self-hosted' && profile !== 'azure')
    issues.push('INFRA_PROFILE: this process runs the production profiles only (self-hosted, azure)');

  const site = need('PUBLIC_SITE_ORIGIN');
  if (site !== undefined) {
    try {
      const { site: apex } = originsFromSite(site);
      if (new URL(apex).hostname.endsWith('.invalid'))
        issues.push('PUBLIC_SITE_ORIGIN: the placeholder origin (.invalid) is not a deployment origin');
    } catch {
      issues.push('PUBLIC_SITE_ORIGIN: must be a bare https origin (with its port when it is not 443)');
    }
  }

  const wiki = need('WIKI_API_ORIGIN');
  if (wiki !== undefined && !HTTPS_ORIGIN.test(wiki))
    issues.push('WIKI_API_ORIGIN: must be a bare https origin (the hop to core is TLS)');

  const header = need('CLIENT_IP_HEADER');
  if (header !== undefined && header !== EDGE_CLIENT_IP_HEADER)
    issues.push(`CLIENT_IP_HEADER: must be ${EDGE_CLIENT_IP_HEADER} (the header the edge writes)`);

  // Node reads this at process start (it cannot be applied later): the stack CA that signed core's certificate
  const ca = need('NODE_EXTRA_CA_CERTS');
  if (ca !== undefined && !isAbsolute(ca)) issues.push('NODE_EXTRA_CA_CERTS: must be an absolute path');

  const rawPort = env['WEB_SSR_HTTP_PORT'];
  const port = rawPort === undefined ? DEFAULT_PORT : /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
  if (port < 1 || port > 65_535) issues.push('WEB_SSR_HTTP_PORT: must be an integer from 1 to 65535');

  let secrets: SecretsLocation | undefined;
  if (profile === 'azure') {
    const vaultUrl = need('AZURE_KEY_VAULT_URL');
    const identityClientId = need('AZURE_CLIENT_ID');
    if (vaultUrl !== undefined && identityClientId !== undefined)
      secrets = { kind: 'key-vault', vaultUrl, identityClientId };
  } else if (profile === 'self-hosted') {
    const dir = need('SECRETS_DIR');
    if (dir !== undefined && !isAbsolute(dir)) issues.push('SECRETS_DIR: must be an absolute path');
    else if (dir !== undefined) secrets = { kind: 'dir', dir };
  }

  if (
    issues.length > 0 ||
    site === undefined ||
    wiki === undefined ||
    secrets === undefined ||
    (profile !== 'self-hosted' && profile !== 'azure')
  )
    throw new WebSsrConfigError(issues);
  return {
    profile,
    port,
    siteOrigin: site,
    wikiApiOrigin: wiki,
    clientIpHeader: EDGE_CLIENT_IP_HEADER,
    secrets,
    bindAddress: env['HTTP_BIND_ADDRESS'],
  };
}
