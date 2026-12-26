import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SelfhostError } from '../cli/errors.js';
import { serialiseInitState, type InitState } from '../cli/init-state.js';
import { pathsFor, volumesFor } from '../cli/layout.js';
import { buildManifest, parseInspect } from '../cli/manifest.js';
import { Settings, writeSettings } from '../cli/settings.js';
import { assertFilesIntact, judgeHealth, loadDeployment, originsFor, parsePs } from '../cli/up.js';
import { assertSettingsComplete } from '../cli/start-checks.js';
import { dockerRunning, FakeDocker, when } from './support/fake-docker.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-up-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const FILES =
  'F|secrets_core/app_core_db_password|400|10010:10010|aaaaaaaaaaaaaaaa\nF|secrets_core/http_tls_cert_pem|400|10010:10010|bbbbbbbbbbbbbbbb';
const EPOCH_2027_06 = String(Math.floor(Date.parse('2027-06-01T00:00:00Z') / 1000));
const withCert = (epoch: string): string => `${FILES}\nC|secrets_core/http_tls_cert_pem|${epoch}|core`;

const state = (over: Partial<InitState> = {}): InitState => ({
  format: 2,
  generation: 'g1',
  status: 'complete',
  project: 'prometheus-selfhost',
  mode: 'rehearsal',
  edgeMode: 'localhost',
  domain: 'prometheusedu.localhost',
  createdAt: '2026-12-16T00:00:00.000Z',
  completedAt: '2026-12-16T00:01:00.000Z',
  volumes: volumesFor('rehearsal'),
  settingsVersion: 0,
  files: buildManifest(parseInspect(FILES)),
  ...over,
});

const settingsFor = (over: Record<string, string> = {}): Settings =>
  new Settings(
    Object.entries({
      SELFHOST_MODE: 'rehearsal',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
      EDGE_MODE: 'localhost',
      EDGE_HTTPS_PORT: '443',
      EDGE_HTTP_PORT: '80',
      PUBLIC_PORT_SUFFIX: '',
      MAILPIT_PORT: '8825',
      ...over,
    }),
  );

let counter = 0;
function deployment(settings: Settings | undefined, recorded: InitState | undefined) {
  counter += 1;
  const paths = pathsFor('prometheus-probe-p5c-unit', join(work, String(counter)));
  if (settings !== undefined) writeSettings(paths.settings, settings);
  const docker = new FakeDocker([
    dockerRunning,
    when(['volume', 'ls', '--filter'], {
      stdout: recorded === undefined ? '' : 'prometheus-probe-p5c-unit_init_state\n',
    }),
    when(['run'], { stdout: recorded === undefined ? '' : serialiseInitState(recorded) }),
  ]);
  return { docker, project: 'prometheus-probe-p5c-unit', paths };
}

const refusal = async (run: Promise<unknown>): Promise<SelfhostError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};

describe('[T8-P5c] up refuses a deployment that is not the one init created (DEPLOYMENT_FACTS_MISMATCH, SELFHOST_NOT_INITIALISED)', () => {
  it('an initialised deployment loads', async () => {
    const loaded = await loadDeployment(deployment(settingsFor(), state()));
    expect(loaded.state.mode).toBe('rehearsal');
  });

  it('control: no settings file, no init record, or an unfinished setup is SELFHOST_NOT_INITIALISED', async () => {
    expect((await refusal(loadDeployment(deployment(undefined, state())))).code).toBe(
      'SELFHOST_NOT_INITIALISED',
    );
    expect((await refusal(loadDeployment(deployment(settingsFor(), undefined)))).code).toBe(
      'SELFHOST_NOT_INITIALISED',
    );
    const unfinished = await refusal(
      loadDeployment(deployment(settingsFor(), state({ status: 'in_progress', files: {} }))),
    );
    expect(unfinished.code).toBe('SELFHOST_NOT_INITIALISED');
    expect(unfinished.nextStep).toContain('pnpm selfhost:init');
  });

  it('control: a settings file that says LIVE over a rehearsal init record is refused, naming both', async () => {
    const error = await refusal(loadDeployment(deployment(settingsFor({ SELFHOST_MODE: 'live' }), state())));
    expect(error.code).toBe('DEPLOYMENT_FACTS_MISMATCH');
    expect(error.status).toBe(3);
    expect(error.details[0]).toContain('init recorded rehearsal');
  });

  it('control: another domain or another edge mode in the settings is refused the same way', async () => {
    expect(
      (
        await refusal(
          loadDeployment(deployment(settingsFor({ PUBLIC_BASE_DOMAIN: 'other.localhost' }), state())),
        )
      ).code,
    ).toBe('DEPLOYMENT_FACTS_MISMATCH');
    expect(
      (await refusal(loadDeployment(deployment(settingsFor({ EDGE_MODE: 'acme' }), state())))).code,
    ).toBe('DEPLOYMENT_FACTS_MISMATCH');
  });
});

describe('[T8-P5c] up refuses tampered files and expired certificates; an expiring one only warns', () => {
  const now = Date.parse('2026-12-17T00:00:00Z');
  const say = (): void => undefined;

  it('intact files and a far certificate pass silently', () => {
    const lines: string[] = [];
    assertFilesIntact(state(), parseInspect(withCert(EPOCH_2027_06)), now, (line) => lines.push(line));
    expect(lines).toEqual([]);
  });

  it('control: a tampered file mode is FILES_TAMPERED (integrity, exit 5) and names the fix', () => {
    const seen = parseInspect(
      withCert(EPOCH_2027_06).replace('app_core_db_password|400', 'app_core_db_password|644'),
    );
    let caught: unknown;
    try {
      assertFilesIntact(state(), seen, now, say);
    } catch (error) {
      caught = error;
    }
    const error = caught as SelfhostError;
    expect(error.code).toBe('FILES_TAMPERED');
    expect(error.status).toBe(5);
    expect(error.nextStep).toContain('pnpm selfhost:init');
  });

  it('control: a changed or missing secret is FILES_TAMPERED', () => {
    expect(() =>
      assertFilesIntact(
        state(),
        parseInspect(FILES.replace('aaaaaaaaaaaaaaaa', '0000000000000000')),
        now,
        say,
      ),
    ).toThrow(/Secret files are missing or differ/);
    expect(() => assertFilesIntact(state(), parseInspect(''), now, say)).toThrow(
      /Secret files are missing or differ/,
    );
  });

  it('control: an EXPIRED leaf is CERT_EXPIRED', () => {
    const expired = String(Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000));
    let caught: unknown;
    try {
      assertFilesIntact(state(), parseInspect(withCert(expired)), now, say);
    } catch (error) {
      caught = error;
    }
    expect((caught as SelfhostError).code).toBe('CERT_EXPIRED');
  });

  it('a leaf with 20 days left starts, with a warning that names it', () => {
    const lines: string[] = [];
    const soon = String(Math.floor(Date.parse('2027-01-06T00:00:00Z') / 1000));
    assertFilesIntact(state(), parseInspect(withCert(soon)), now, (line) => lines.push(line));
    expect(lines[0]).toContain('expires in 20 days');
  });
});

describe('[T8-P5c] health: every service healthy, migrate exited 0', () => {
  const rows = [
    { Service: 'migrate', State: 'exited', ExitCode: 0 },
    { Service: 'core', State: 'running', Health: 'healthy' },
    { Service: 'edge', State: 'running', Health: 'healthy' },
  ];
  const expected = ['migrate', 'core', 'edge'];

  it('all good', () => {
    expect(judgeHealth(rows, expected).problems).toEqual([]);
  });

  it('control: migrate with a non-zero exit code, an unhealthy service, a restarting one and a missing one are each a problem', () => {
    expect(
      judgeHealth([{ Service: 'migrate', State: 'exited', ExitCode: 1 }, ...rows.slice(1)], expected)
        .problems[0],
    ).toContain('migrate: exited, exit code 1');
    expect(
      judgeHealth(
        [rows[0] ?? {}, { Service: 'core', State: 'running', Health: 'unhealthy' }, rows[2] ?? {}],
        expected,
      ).problems,
    ).toEqual(['core: running, unhealthy']);
    expect(
      judgeHealth(
        [rows[0] ?? {}, { Service: 'core', State: 'restarting', Health: '' }, rows[2] ?? {}],
        expected,
      ).problems,
    ).toEqual(['core: restarting']);
    expect(judgeHealth(rows.slice(0, 2), expected).problems).toEqual(['edge: not started']);
  });

  it('reads compose ps output as one object per line and as one array', () => {
    const line = (r: object): string => JSON.stringify(r);
    expect(parsePs(`${line(rows[0] ?? {})}\n${line(rows[1] ?? {})}\n`)).toHaveLength(2);
    expect(parsePs(JSON.stringify(rows))).toHaveLength(3);
    expect(parsePs('')).toEqual([]);
  });
});

describe('[T8-P5c] the addresses at the end of `up`', () => {
  it('carry the port when it is not 443, and Mailpit only in a rehearsal', () => {
    const origins = originsFor(settingsFor({ PUBLIC_PORT_SUFFIX: ':8443' }));
    expect(origins.site).toBe('https://prometheusedu.localhost:8443/');
    expect(origins.app).toBe('https://app.prometheusedu.localhost:8443/');
    expect(origins.mail).toBe('https://127.0.0.1:8825/');
    expect(originsFor(settingsFor({ SELFHOST_MODE: 'live' })).mail).toBeUndefined();
  });
});

describe('[R1 early read M-13, M-14] up on a settings file from before the explicit settings: a clear upgrade path, not a Compose error', () => {
  const OLD = settingsFor({ BREAKER_UAH_PER_EUR: '45' });

  it('control: a complete file passes (the explicit settings may be empty in a live file: that is LIVE_SETTINGS_MISSING territory, not this refusal)', () => {
    const complete = settingsFor({
      PRICING_CATALOG: 'BETA_PRE_VAT',
      AZ_VAT_REGIME: 'PRE_STS_BETA',
      ACTIVE_SEASON: '2027-FALL',
      CAMPAIGNS_ENABLED: 'true',
      DOCUMENT_CHECKING: 'disabled',
    });
    expect(() => assertSettingsComplete(complete, 'rehearsal')).not.toThrow();
    const empty = settingsFor({
      PRICING_CATALOG: '',
      AZ_VAT_REGIME: '',
      ACTIVE_SEASON: '',
      CAMPAIGNS_ENABLED: '',
      DOCUMENT_CHECKING: '',
    });
    expect(() => assertSettingsComplete(empty, 'live')).not.toThrow();
  });

  it('an older file is SETTINGS_OUTDATED (exit 3): it names every missing line and the one command that fixes it', () => {
    const error = (() => {
      try {
        assertSettingsComplete(OLD, 'rehearsal');
      } catch (caught) {
        return caught as SelfhostError;
      }
      throw new Error('expected a SelfhostError');
    })();
    expect(error.code).toBe('SETTINGS_OUTDATED');
    expect(error.status).toBe(3);
    expect(error.details).toEqual([
      'PRICING_CATALOG',
      'AZ_VAT_REGIME',
      'ACTIVE_SEASON',
      'CAMPAIGNS_ENABLED',
      'DOCUMENT_CHECKING',
    ]);
    expect(error.nextStep).toContain('pnpm selfhost:init');
    expect(error.nextStep).toContain('Nothing was started');
  });

  it('a file that lacks only one of them names only that one', () => {
    const error = (() => {
      try {
        assertSettingsComplete(
          settingsFor({
            PRICING_CATALOG: 'BETA_PRE_VAT',
            AZ_VAT_REGIME: 'PRE_STS_BETA',
            ACTIVE_SEASON: '2027-FALL',
            DOCUMENT_CHECKING: 'disabled',
          }),
          'live',
        );
      } catch (caught) {
        return caught as SelfhostError;
      }
      throw new Error('expected a SelfhostError');
    })();
    expect(error.details).toEqual(['CAMPAIGNS_ENABLED']);
    expect(error.nextStep).toContain('empty, for you to fill in');
  });
});
