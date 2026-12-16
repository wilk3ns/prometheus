import { describe, expect, it } from 'vitest';
import { SelfhostError } from '../cli/errors.js';
import { initSettings, parseSettings, Settings } from '../cli/settings.js';

const request = {
  mode: 'rehearsal' as const,
  edgeMode: 'localhost' as const,
  domain: 'prometheusedu.localhost',
  httpsPort: 443,
  httpPort: 80,
  mailpitPort: 8825,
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
