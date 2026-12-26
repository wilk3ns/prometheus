import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SelfhostError } from './errors.js';
import type { EdgeMode } from './init-state.js';
import type { Mode } from './layout.js';

/**
 * The settings file: `KEY=value` lines Compose reads with `--env-file`, written by `init` and by `up` (the image digests) and edited by the founder for the live-only values. It holds NO secret: a key
 * that looks like one is refused on read and write (secrets are files in volumes), and the file's name matches no `.env*` or `*secret*` pattern.
 */
export class Settings {
  private readonly values: Map<string, string>;

  constructor(entries: Iterable<readonly [string, string]> = []) {
    this.values = new Map(entries);
  }

  get(key: string): string | undefined {
    return this.values.get(key);
  }

  require(key: string): string {
    const value = this.values.get(key);
    if (value === undefined || value === '') throw new Error(`settings: ${key} is not set`);
    return value;
  }

  set(key: string, value: string): this {
    assertSettable(key, value);
    this.values.set(key, value);
    return this;
  }

  has(key: string): boolean {
    return this.values.has(key);
  }

  entries(): [string, string][] {
    return [...this.values];
  }

  /** The variables as a process environment for `docker compose` (the file itself is passed with `--env-file`). */
  toRecord(): Record<string, string> {
    return Object.fromEntries(this.values);
  }

  equals(other: Settings): boolean {
    return this.render() === other.render();
  }

  render(): string {
    const lines = [...this.values]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${quote(value)}`);
    return [
      '# Written by pnpm selfhost:init and pnpm selfhost:up. It holds NO secret (secrets are files in Docker volumes).',
      '# You may edit the values; keep one KEY=value per line. The image lines are pinned by pnpm selfhost:up.',
      ...lines,
      '',
    ].join('\n');
  }
}

/** A setting name that looks like a credential, and the value shapes of one: a secret never goes into this file. */
const SECRET_KEY = /(PASSWORD|SECRET|TOKEN|PRIVATE|CREDENTIAL|API_KEY|_JWK|_PEM|_KEY$)/i;
const PUBLIC_KEYS = new Set(['TURNSTILE_SITE_KEY', 'STRIPE_PUBLISHABLE_KEY']);
const SECRET_VALUE = /(-----BEGIN [A-Z ]+-----|:\/\/[^/@\s:]*:[^/@\s]+@)/;
const KEY = /^[A-Z][A-Z0-9_]*$/;

function assertSettable(key: string, value: string): void {
  if (!KEY.test(key)) throw new Error(`settings: "${key}" is not a variable name`);
  if (/[\r\n']/.test(value)) throw new Error(`settings: the value of ${key} has a line break or a quote`);
  if ((SECRET_KEY.test(key) && !PUBLIC_KEYS.has(key)) || SECRET_VALUE.test(value))
    throw new SelfhostError(
      'INIT_INPUT_INVALID',
      `${key} looks like a secret, and secrets are never kept in the settings file.`,
      'Remove the line; secrets are files in Docker volumes (pnpm selfhost:secret, a later step).',
    );
}

/** Values with a character Compose's env-file parser treats specially are single-quoted (a single quote itself is refused above). */
const quote = (value: string): string => (/[\s"#$\\{}]/.test(value) ? `'${value}'` : value);

export function parseSettings(text: string): Settings {
  const settings = new Settings();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 1) throw new Error(`settings: this line is not KEY=value: ${line.slice(0, 40)}`);
    const value = line.slice(at + 1);
    settings.set(line.slice(0, at), /^'.*'$/.test(value) ? value.slice(1, -1) : value);
  }
  return settings;
}

export function readSettings(path: string): Settings | undefined {
  try {
    return parseSettings(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Atomic: a crash leaves the old file or the new one, never half of one. */
export function writeSettings(path: string, settings: Settings): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${String(process.pid)}`;
  writeFileSync(temporary, settings.render());
  renameSync(temporary, path);
}

export interface InitRequest {
  readonly mode: Mode;
  readonly edgeMode: EdgeMode;
  readonly domain: string;
  readonly httpsPort: number;
  readonly httpPort: number;
  readonly mailpitPort: number;
  /** As `erasuresFolder` writes it (absolute, forward slashes). */
  readonly erasuresDir: string;
}

/** The folder of this computer mounted into the core for the exports of the erasure record. */
export const ERASURES_SETTING = 'ERASURES_EXPORT_HOST_DIR';

/** Where the core reaches the doc-sandbox of this stack: plain HTTP on the air-gapped `sbx_internal` (every job is signed). */
export const SANDBOX_ADDRESS = 'http://doc-sandbox:8080';

export const REHEARSAL_DOMAIN = 'prometheusedu.localhost';
export const DEFAULT_HTTPS_PORT = 443;
export const DEFAULT_HTTP_PORT = 80;
export const DEFAULT_MAILPIT_PORT = 8825;
/** The rehearsal's circuit-breaker rate (CB-05, UAH per EUR): a placeholder that only has to exist. A live deployment states its own and has no default. */
export const REHEARSAL_BREAKER_UAH_PER_EUR = '45';

/**
 * R1 early read M-13 and M-14: settings a production profile never takes from a default. A rehearsal states the choices the first versions applied silently (so nothing changes for the founder);
 * a LIVE deployment gets the names with EMPTY values for the operator to decide (`up` then lists them as missing). `init` adds only the names that are absent from the file, so an
 * existing deployment's own values are never touched and a deployment written before these settings existed is upgraded by running `pnpm selfhost:init` again.
 */
export const REHEARSAL_EXPLICIT_SETTINGS: Readonly<Record<string, string>> = Object.freeze({
  PRICING_CATALOG: 'BETA_PRE_VAT',
  AZ_VAT_REGIME: 'PRE_STS_BETA',
  ACTIVE_SEASON: '2027-FALL',
  CAMPAIGNS_ENABLED: 'true',
  // the document sandbox is part of the stack (T8 P6-4); its address is written with it (`initSettings`)
  DOCUMENT_CHECKING: 'enabled',
});

/** The explicit settings the file does not mention at all (an empty value is a decision still to be made, not a missing line). */
export function missingExplicitSettings(settings: Settings): string[] {
  return Object.keys(REHEARSAL_EXPLICIT_SETTINGS).filter((name) => !settings.has(name));
}

/** The part of the settings that `init` owns, from a request. The image pins and the founder's live values are not touched here. */
export function initSettings(existing: Settings | undefined, request: InitRequest): Settings {
  const settings = new Settings(existing?.entries() ?? []);
  settings
    .set('SELFHOST_MODE', request.mode)
    .set('PUBLIC_BASE_DOMAIN', request.domain)
    .set('EDGE_MODE', request.edgeMode)
    .set('EDGE_HTTPS_PORT', String(request.httpsPort))
    .set('EDGE_HTTP_PORT', String(request.httpPort))
    .set('PUBLIC_PORT_SUFFIX', request.httpsPort === 443 ? '' : `:${String(request.httpsPort)}`)
    .set(ERASURES_SETTING, request.erasuresDir);
  if (request.mode === 'rehearsal') {
    settings.set('MAILPIT_PORT', String(request.mailpitPort));
    if (!settings.has('BREAKER_UAH_PER_EUR'))
      settings.set('BREAKER_UAH_PER_EUR', REHEARSAL_BREAKER_UAH_PER_EUR);
  }
  // a rehearsal that is only now told about document checking also gets the sandbox's address; a file that already decided is left to the settings migration
  if (request.mode === 'rehearsal' && !settings.has('DOCUMENT_CHECKING'))
    settings.set('SANDBOX_URL', SANDBOX_ADDRESS);
  for (const [name, rehearsalValue] of Object.entries(REHEARSAL_EXPLICIT_SETTINGS))
    if (!settings.has(name)) settings.set(name, request.mode === 'rehearsal' ? rehearsalValue : '');
  return settings;
}
