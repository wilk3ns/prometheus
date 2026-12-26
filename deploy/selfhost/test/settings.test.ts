import { describe, expect, it } from 'vitest';
import { SelfhostError } from '../cli/errors.js';
import {
  initSettings,
  missingExplicitSettings,
  parseSettings,
  REHEARSAL_EXPLICIT_SETTINGS,
  Settings,
} from '../cli/settings.js';

const request = {
  mode: 'rehearsal' as const,
  edgeMode: 'localhost' as const,
  domain: 'prometheusedu.localhost',
  httpsPort: 443,
  httpPort: 80,
  mailpitPort: 8825,
  erasuresDir: 'D:/exports of erasures',
};

describe('[T8-P5c] the settings file holds no secret and round-trips', () => {
  it('a rehearsal writes the domain, the ports, the mode and the placeholder breaker rate; 443 has no port suffix', () => {
    const settings = initSettings(undefined, request);
    expect(settings.get('PUBLIC_PORT_SUFFIX')).toBe('');
    expect(settings.get('SELFHOST_MODE')).toBe('rehearsal');
    expect(settings.get('BREAKER_UAH_PER_EUR')).toBe('45');
    expect(initSettings(undefined, { ...request, httpsPort: 8443 }).get('PUBLIC_PORT_SUFFIX')).toBe(':8443');
  });

  it('a live deployment has no default breaker rate and no Mailpit port (the founder must state the rate)', () => {
    const live = initSettings(undefined, {
      ...request,
      mode: 'live',
      edgeMode: 'acme',
      domain: 'prometheusedu.com',
    });
    expect(live.has('BREAKER_UAH_PER_EUR')).toBe(false);
    expect(live.has('MAILPIT_PORT')).toBe(false);
  });

  it("re-running with the same request changes nothing, and the founder's own live values and the pinned images survive", () => {
    const first = initSettings(undefined, request)
      .set('PROMETHEUS_CORE_IMAGE', 'prometheus-selfhost/core@sha256:abc')
      .set('OPENAI_PII_ALLOWED_HOSTS', 'api.openai.com');
    const again = initSettings(first, request);
    expect(again.equals(first)).toBe(true);
    expect(again.get('OPENAI_PII_ALLOWED_HOSTS')).toBe('api.openai.com');
  });

  it('parse(render(x)) is x, including a JSON value with quotes', () => {
    const settings = new Settings([
      ['VAT_REGISTRATIONS_JSON', '{"AZ":"1234567890"}'],
      ['PLAIN', 'value'],
    ]);
    const back = parseSettings(settings.render());
    expect(back.get('VAT_REGISTRATIONS_JSON')).toBe('{"AZ":"1234567890"}');
    expect(back.equals(settings)).toBe(true);
  });

  it('control: a secret-looking name, a key, a password in a URL, or a line break is refused', () => {
    for (const [key, value] of [
      ['STRIPE_SECRET_KEY', 'x'],
      ['DB_PASSWORD', 'x'],
      ['SOMETHING', 'postgresql://user:hunter2@db/x'],
      ['SOMETHING', '-----BEGIN PRIVATE KEY-----'],
    ] as const) {
      let refused: unknown;
      try {
        new Settings().set(key, value);
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(SelfhostError);
    }
    expect(() => new Settings().set('A', 'x\ny')).toThrow(/line break/);
  });

  it('the public keys of the web runtime config are not secrets', () => {
    expect(() =>
      new Settings().set('TURNSTILE_SITE_KEY', '0x4AAAA').set('STRIPE_PUBLISHABLE_KEY', 'pk_test_x'),
    ).not.toThrow();
  });
});

describe('[R1 early read M-13, M-14] the explicit settings: init writes them, and a deployment from before them is upgraded, not stranded', () => {
  const NAMES = [
    'PRICING_CATALOG',
    'AZ_VAT_REGIME',
    'ACTIVE_SEASON',
    'CAMPAIGNS_ENABLED',
    'DOCUMENT_CHECKING',
  ];

  it('a rehearsal states the choices the first versions applied silently (so the founder sees no change), and says documents are checked (by the sandbox of this stack)', () => {
    const settings = initSettings(undefined, request);
    expect(NAMES.map((name) => settings.get(name))).toEqual([
      'BETA_PRE_VAT',
      'PRE_STS_BETA',
      '2027-FALL',
      'true',
      'enabled',
    ]);
    expect(settings.get('SANDBOX_URL')).toBe('http://doc-sandbox:8080');
    expect(Object.keys(REHEARSAL_EXPLICIT_SETTINGS)).toEqual(NAMES);
    expect(missingExplicitSettings(settings)).toEqual([]);
  });

  it('a live deployment gets the names with EMPTY values (a decision for the operator), never a default', () => {
    const live = initSettings(undefined, {
      ...request,
      mode: 'live',
      edgeMode: 'acme',
      domain: 'prometheusedu.com',
    });
    for (const name of NAMES) {
      expect(live.has(name), name).toBe(true);
      expect(live.get(name), name).toBe('');
    }
  });

  it("upgrade: a settings file written at fb4873d lacks them; init adds exactly those and keeps every other value, including the founder's own", () => {
    const before = new Settings([
      ['SELFHOST_MODE', 'rehearsal'],
      ['PUBLIC_BASE_DOMAIN', 'prometheusedu.localhost'],
      ['EDGE_MODE', 'localhost'],
      ['EDGE_HTTPS_PORT', '443'],
      ['EDGE_HTTP_PORT', '80'],
      ['PUBLIC_PORT_SUFFIX', ''],
      ['MAILPIT_PORT', '8825'],
      ['BREAKER_UAH_PER_EUR', '45'],
      ['PROMETHEUS_CORE_IMAGE', 'prometheus-selfhost/core@sha256:abc'],
    ]);
    expect(missingExplicitSettings(before)).toEqual(NAMES);
    const after = initSettings(before, request);
    expect(missingExplicitSettings(after)).toEqual([]);
    expect(after.equals(before)).toBe(false);
    expect(after.get('PROMETHEUS_CORE_IMAGE')).toBe('prometheus-selfhost/core@sha256:abc');
    // and it is stable: a second run changes nothing
    expect(initSettings(after, request).equals(after)).toBe(true);
  });

  it("a value the operator already chose is never overwritten, not even with the rehearsal's choice", () => {
    const chosen = initSettings(undefined, request)
      .set('PRICING_CATALOG', 'OPTION_C_VAT_INCLUSIVE')
      .set('CAMPAIGNS_ENABLED', 'false');
    const again = initSettings(chosen, request);
    expect(again.get('PRICING_CATALOG')).toBe('OPTION_C_VAT_INCLUSIVE');
    expect(again.get('CAMPAIGNS_ENABLED')).toBe('false');
  });

  it('an empty value is a decision still to be made, not a missing line (up lists it as missing instead of sending the founder to init)', () => {
    const live = initSettings(undefined, {
      ...request,
      mode: 'live',
      edgeMode: 'acme',
      domain: 'prometheusedu.com',
    });
    expect(missingExplicitSettings(live)).toEqual([]);
  });
});
