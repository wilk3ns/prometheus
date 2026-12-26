// T8 P3 (ADR-S-T8-04): the runtime config the browser harness serves in place of the edge's `/runtime-config.js`, and the placeholder
// substitution the edge runs on web-public's prerendered files. Both come from @prometheus/runtime-config itself (the same renderer and
// substitution the edge image runs), so a harness can never serve a file the apps would refuse.
//   node --import tsx support/runtime-config.ts write <dir> <local-edge|live|rehearsal> [edgePort]
//     writes <dir>/runtime-config.js and substitutes the placeholder origins in every .html/.xml/.txt under <dir> (a TEST build root only)
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import {
  RUNTIME_CONFIG_PATH,
  renderRuntimeConfigScript,
  substituteSitePlaceholders,
  type RuntimeConfig,
} from '../../../packages/runtime-config/src/index.ts';

type Values = { -readonly [K in keyof RuntimeConfig]: RuntimeConfig[K] };

/**
 * The probe static servers (playwright.config.ts): the production origins the specs already assert links against, every capability on,
 * identifiers that never reach a vendor (the strict probe CSP blocks every vendor origin; no Stripe key, so the card form shows its
 * unavailable state as it always has on these servers).
 */
export const LIVE: Values = {
  v: 1,
  domain: 'prometheusedu.eu',
  origins: {
    site: 'https://prometheusedu.eu',
    app: 'https://app.prometheusedu.eu',
    pay: 'https://pay.prometheusedu.eu',
    ops: 'https://ops.prometheusedu.eu',
    blob: 'https://blob.prometheusedu.eu',
  },
  vendorMode: 'live',
  googleClientId: 'e2e-google-client.apps.googleusercontent.com',
  appleClientId: 'eu.prometheusedu.e2e',
  turnstileSiteKey: 'e2e-turnstile-site-key',
  stripePublishableKey: null,
  voice: true,
  telegramBot: 'PrometheusEduBot',
};

/** A1 H-1 rehearsal defaults: Turnstile, payments, voice, Telegram, Google and Apple all off. */
export const REHEARSAL: Values = {
  ...LIVE,
  vendorMode: 'rehearsal',
  googleClientId: null,
  appleClientId: null,
  turnstileSiteKey: null,
  stripePublishableKey: null,
  voice: false,
  telegramBot: null,
};

/** The local 4-origin edge (smoke:t7, the journeys, e2e:edge): the `.localhost` names on the edge port, the local MinIO, the fakes. */
export function localEdge(port = '7080'): Values {
  const at = (sub: string): string => `http://${sub}prometheusedu.localhost:${port}`;
  return {
    ...LIVE,
    domain: 'prometheusedu.localhost',
    origins: {
      site: at(''),
      app: at('app.'),
      pay: at('pay.'),
      ops: at('ops.'),
      blob: 'http://localhost:9000',
    },
    turnstileSiteKey: 'local-turnstile-fake',
    stripePublishableKey: 'pk_test_localstripefake',
  };
}

export const runtimeConfigScript = (values: Values): string => renderRuntimeConfigScript(values);

const SUBSTITUTED = new Set(['.html', '.xml', '.txt']);

/** The edge's start-up step, on a TEST build root: `/runtime-config.js` written, every placeholder origin substituted. */
export function prepareRoot(dir: string, values: Values): void {
  writeFileSync(join(dir, RUNTIME_CONFIG_PATH.slice(1)), runtimeConfigScript(values));
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (SUBSTITUTED.has(extname(name))) {
        const text = readFileSync(path, 'utf8');
        const next = substituteSitePlaceholders(text, values.origins);
        if (next !== text) writeFileSync(path, next);
      }
    }
  };
  walk(dir);
}

/** What a served text file looks like after the edge's substitution (the probe static servers do it per response). */
export const substituted = (text: string, values: Values = LIVE): string =>
  substituteSitePlaceholders(text, values.origins);

const PRESETS: Readonly<Record<string, (port?: string) => Values>> = {
  'local-edge': localEdge,
  live: () => LIVE,
  rehearsal: () => REHEARSAL,
};

if (process.argv[1]?.endsWith('runtime-config.ts') === true && process.argv[2] === 'write') {
  const [, , , dir, preset, port] = process.argv;
  const make = preset === undefined ? undefined : PRESETS[preset];
  if (dir === undefined || make === undefined)
    throw new Error('usage: runtime-config.ts write <dir> <local-edge|live|rehearsal> [edgePort]');
  prepareRoot(dir, make(port));
  console.log(`runtime-config: ${dir} prepared (${preset})`);
}
