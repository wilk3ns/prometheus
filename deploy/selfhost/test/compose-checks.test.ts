// T8 P5c: what `selfhost:up` decides from the RENDERED stack (needs the docker CLI, no daemon): the four deployment facts against each other and against init, and the COMPLETE list of what a live deployment
// still lacks. Each rule has its failing control.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  PLACEHOLDER_IMAGES,
  assertComposeRules,
  assertFactsAgree,
  coreEnvironment,
  renderCompose,
  type Rendered,
} from '../cli/compose.js';
import { DockerCli } from '../cli/docker.js';
import { type SelfhostError } from '../cli/errors.js';
import { IMAGE_ROLES, settingKey } from '../cli/images.js';
import { composeRequiredNames, liveSettingsMissing } from '../cli/live-settings.js';
import { REHEARSAL_EXPLICIT_SETTINGS, SANDBOX_ADDRESS, Settings } from '../cli/settings.js';

const DIR = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'selfhost-compose-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const REHEARSAL = {
  SELFHOST_MODE: 'rehearsal',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
  EDGE_MODE: 'localhost',
  EDGE_HTTPS_PORT: '443',
  EDGE_HTTP_PORT: '80',
  PUBLIC_PORT_SUFFIX: '',
  MAILPIT_PORT: '8825',
  BREAKER_UAH_PER_EUR: '45',
  ...REHEARSAL_EXPLICIT_SETTINGS,
  SANDBOX_URL: SANDBOX_ADDRESS,
};
const LIVE = {
  SELFHOST_MODE: 'live',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.com',
  EDGE_MODE: 'acme',
  EDGE_HTTPS_PORT: '443',
  EDGE_HTTP_PORT: '80',
  PUBLIC_PORT_SUFFIX: '',
};

const docker = new DockerCli();
const render = (mode: 'rehearsal' | 'live', values: Record<string, string>): Promise<Rendered> =>
  renderCompose({
    docker,
    project: 'prometheus-probe-p5c-unit',
    mode,
    variables: { ...PLACEHOLDER_IMAGES, ...values },
    settingsKeys: Object.keys(values),
  });

const INIT = { mode: 'rehearsal', edgeMode: 'localhost', domain: 'prometheusedu.localhost' } as const;

describe("[T8-P5c] the four deployment facts (assertDeploymentFactsAgree) and init's record", () => {
  it('the real rehearsal definition passes the safety rules and agrees with itself and with init', async () => {
    const rendered = await render('rehearsal', REHEARSAL);
    expect(() => {
      assertComposeRules(rendered, 'rehearsal');
      assertFactsAgree(rendered, INIT);
    }).not.toThrow();
  });

  it('control: a mode that differs from what init recorded is DEPLOYMENT_FACTS_MISMATCH (a live definition against a rehearsal record)', async () => {
    const rendered = await render('live', { ...LIVE, BREAKER_UAH_PER_EUR: '45' });
    let caught: unknown;
    try {
      assertFactsAgree(rendered, INIT);
    } catch (error) {
      caught = error;
    }
    const error = caught as SelfhostError;
    expect(error.code).toBe('DEPLOYMENT_FACTS_MISMATCH');
    expect(error.details.join(' ')).toContain('mode: init recorded rehearsal, the stack would run live');
  });

  it('control: an overlay that moves ONE service (the ops-api) to another mode is refused on all four facts, whatever init recorded', () => {
    const overlay = join(work, 'overlay.yaml');
    writeFileSync(
      overlay,
      'services:\n  ops-api:\n    environment:\n      EDGE_BIND_ADDRESS: 0.0.0.0\n      VENDOR_MODE: live\n',
    );
    const values = { ...PLACEHOLDER_IMAGES, ...REHEARSAL };
    const result = spawnSync(
      'docker',
      [
        'compose',
        '-p',
        'prometheus-probe-p5c-unit',
        '-f',
        join(DIR, 'compose.yaml'),
        '-f',
        join(DIR, 'compose.rehearsal.yaml'),
        '-f',
        overlay,
        'config',
        '--format',
        'json',
      ],
      { env: { ...process.env, ...values }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    expect(result.status).toBe(0);
    const rendered = JSON.parse(result.stdout) as Rendered;
    let caught: unknown;
    try {
      assertFactsAgree(rendered, INIT);
    } catch (error) {
      caught = error;
    }
    expect((caught as SelfhostError).code).toBe('DEPLOYMENT_FACTS_MISMATCH');
    expect((caught as SelfhostError).details.join(' ')).toMatch(/vendorMode|bindAddress/);
    expect(() => assertComposeRules(rendered, 'rehearsal')).toThrow(/safety rule/);
  });
});

describe('[T8-P5c] a live start with values missing is refused with the COMPLETE list (LIVE_SETTINGS_MISSING)', () => {
  it("lists every missing value at once: what Compose requires AND every refusal of the core's own loader", async () => {
    const rendered = await render('live', { ...LIVE, BREAKER_UAH_PER_EUR: '1' });
    const missing = liveSettingsMissing(new Settings(Object.entries(LIVE)), coreEnvironment(rendered));
    const text = missing.join('\n');
    expect(text).toContain('BREAKER_UAH_PER_EUR: required');
    expect(text).toContain('OPENAI_PII_ALLOWED_HOSTS');
    expect(text).toContain('VERTEX_PII_ALLOWED_HOSTS');
    expect(text).toContain('TURNSTILE_HOSTNAMES');
    expect(text).toContain('SIGN_IN_UNAVAILABLE');
    // R1 early read M-13 / M-14: the explicit settings are on the list too, each under its own code, and a live deployment is refused for document checking until the sandbox exists
    for (const name of Object.keys(REHEARSAL_EXPLICIT_SETTINGS))
      expect(text, name).toContain(`SETTING_REQUIRED: ${name}:`);
    expect(missing.length).toBeGreaterThanOrEqual(10);
  });

  it('the live-only variables pass through compose: setting them in the settings changes what the core receives, and each one that is set leaves the list', async () => {
    const complete = {
      ...LIVE,
      BREAKER_UAH_PER_EUR: '45',
      OPENAI_PII_ALLOWED_HOSTS: 'api.openai.com',
      VERTEX_PII_ALLOWED_HOSTS: 'europe-west4-aiplatform.googleapis.com',
      TURNSTILE_HOSTNAMES: 'prometheusedu.com',
      GOOGLE_OIDC: 'enabled',
      GOOGLE_OIDC_CLIENT_IDS: 'client-1.apps.googleusercontent.com',
    };
    const rendered = await render('live', complete);
    const env = coreEnvironment(rendered);
    expect(env['OPENAI_PII_ALLOWED_HOSTS']).toBe('api.openai.com');
    expect(env['GOOGLE_OIDC_CLIENT_IDS']).toBe('client-1.apps.googleusercontent.com');
    const text = liveSettingsMissing(new Settings(Object.entries(complete)), env).join('\n');
    expect(text).not.toContain('OPENAI_PII_ALLOWED_HOSTS');
    expect(text).not.toContain('TURNSTILE_HOSTNAMES');
    expect(text).not.toContain('SIGN_IN_UNAVAILABLE');
  });

  it("a rehearsal needs none of them: the same pass-through variables stay empty and the core's loader accepts it", async () => {
    const rendered = await render('rehearsal', REHEARSAL);
    expect(liveSettingsMissing(new Settings(Object.entries(REHEARSAL)), coreEnvironment(rendered))).toEqual(
      [],
    );
  });

  it("the image variables are pinned by `up` and are never on the founder's list", () => {
    expect(composeRequiredNames().some((name) => name.endsWith('_IMAGE'))).toBe(false);
    expect(composeRequiredNames()).toEqual(
      expect.arrayContaining(['BREAKER_UAH_PER_EUR', 'EDGE_MODE', 'PUBLIC_BASE_DOMAIN']),
    );
  });
});

describe('[R1 early read M-12] rehearsal and live run the same image digests', () => {
  const digests = Object.fromEntries(
    IMAGE_ROLES.map((role, i) => [
      settingKey(role),
      `prometheus-selfhost/${role}@sha256:${String(i + 1).repeat(64)}`,
    ]),
  );
  const imagesOf = (rendered: Rendered): Record<string, string> =>
    Object.fromEntries(
      Object.entries(rendered['services'] ?? {}).map(([name, service]) => [
        name,
        (service as { image?: string }).image ?? '',
      ]),
    );
  const SERVICE_OF_ROLE: Record<(typeof IMAGE_ROLES)[number], string[]> = {
    core: ['core'],
    'ops-api': ['ops-api'],
    migrate: ['migrate'],
    edge: ['edge'],
    'web-ssr': ['web-ssr'],
    'doc-sandbox': ['doc-sandbox'],
    'wiki-curator': ['curator'],
    'curator-net': ['curator-net'],
  };

  it('given one set of six digests, every first-party service runs exactly its digest in both modes, and the overlay adds only Mailpit', async () => {
    const rehearsal = imagesOf(await render('rehearsal', { ...REHEARSAL, ...digests }));
    const live = imagesOf(await render('live', { ...LIVE, BREAKER_UAH_PER_EUR: '45', ...digests }));
    for (const role of IMAGE_ROLES)
      for (const service of SERVICE_OF_ROLE[role]) {
        expect(rehearsal[service], `rehearsal ${service}`).toBe(digests[settingKey(role)]);
        expect(live[service], `live ${service}`).toBe(digests[settingKey(role)]);
      }
    const onlyInRehearsal = Object.keys(rehearsal).filter((name) => !(name in live));
    expect(onlyInRehearsal).toEqual(['mailpit']);
    expect(rehearsal['mailpit']).not.toContain('prometheus-selfhost/');
  });

  it('the overlay can neither build an image nor name a first-party one (it could not run anything else than the production digests)', () => {
    const overlay = readFileSync(join(DIR, 'compose.rehearsal.yaml'), 'utf8');
    expect(overlay).not.toMatch(/^\s*build:/m);
    expect(overlay).not.toMatch(/PROMETHEUS_[A-Z_]+_IMAGE/);
    expect(overlay).not.toMatch(/prometheus-selfhost\//);
  });

  it('CONTROL: a different digest for one role is what the render shows, so the equality above can fail', async () => {
    const other = { ...digests, [settingKey('core')]: `prometheus-selfhost/core@sha256:${'f'.repeat(64)}` };
    const rehearsal = imagesOf(await render('rehearsal', { ...REHEARSAL, ...other }));
    const live = imagesOf(await render('live', { ...LIVE, BREAKER_UAH_PER_EUR: '45', ...digests }));
    expect(rehearsal['core']).not.toBe(live['core']);
  });
});
