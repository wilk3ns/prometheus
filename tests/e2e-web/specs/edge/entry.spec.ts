// ADR-S-T7-22 localized entry: the bare apex `/` is a 302 chosen by the edge from the visitor's country (a header the T8 edge sets; `X-Edge-Country` locally) and Accept-Language.
// Precedence: explicit URL locale untouched > country AZ > no Accept-Language > first az/ru/en tag > Russian-speaking country > en. No cookie, no User-Agent, no Referer is read.
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { ENTRY, entryLocale } from '../../../../deploy/edge/matrix.mjs';
import { edgeRequest } from '../../support/edge-http.ts';
import { resetStubs } from '../../support/edge-stubs.ts';

test.beforeEach(resetStubs);

const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const entry = (path: string, headers: Record<string, string>) => edgeRequest('public', path, { headers });
const country = (c: string): Record<string, string> => ({ 'x-edge-country': c });
const language = (l: string): Record<string, string> => ({ 'accept-language': l });

const ROWS: ReadonlyArray<[string, string, Record<string, string>, string]> = [
  ['AZ visitor with a Russian browser still gets az', '/', { ...country('AZ'), ...language('ru') }, '/az/'],
  [
    'KZ with kk (not a site language) falls to the country list: ru',
    '/',
    { ...country('KZ'), ...language('kk') },
    '/ru/',
  ],
  ['DE with de falls to en', '/', { ...country('DE'), ...language('de') }, '/en/'],
  ['DE with ru follows the browser: ru', '/', { ...country('DE'), ...language('ru') }, '/ru/'],
  ['no country header with en follows the browser: en', '/', language('en'), '/en/'],
  [
    'no Accept-Language from the US (a crawler without a UA check) is az',
    '/',
    { ...country('US'), 'user-agent': GOOGLEBOT },
    '/az/',
  ],
  [
    'Googlebot UA from DE with en is en: the UA is never read',
    '/',
    { ...country('DE'), ...language('en'), 'user-agent': GOOGLEBOT },
    '/en/',
  ],
  ['the query survives', '/?utm_source=x', country('AZ'), '/az/?utm_source=x'],
  ['an empty Accept-Language counts as none', '/', { ...country('US'), 'accept-language': '' }, '/az/'],
  [
    'the first listed tag that is az/ru/en wins, in order: de, ru, en is ru',
    '/',
    language('de-DE, ru;q=0.8, en;q=0.5'),
    '/ru/',
  ],
  [
    'en-US,en;q=0.9,ru;q=0.8 is en (position, not alphabet)',
    '/',
    language('en-US,en;q=0.9,ru;q=0.8'),
    '/en/',
  ],
  [
    'ru;q=0 is not acceptable: DE with only ru;q=0 is en',
    '/',
    { ...country('DE'), ...language('ru;q=0') },
    '/en/',
  ],
  [
    'az;q=0, ru picks ru: a zero weight is skipped, not chosen',
    '/',
    { ...country('DE'), ...language('az;q=0, ru') },
    '/ru/',
  ],
  [
    'ru;q=0.001 still counts (the weight is positive)',
    '/',
    { ...country('DE'), ...language('ru;q=0.001') },
    '/ru/',
  ],
  ['a lower-case country header is read', '/', { ...country('az'), ...language('ru') }, '/az/'],
];

for (const [title, path, headers, location] of ROWS) {
  test(`entry: ${title}`, async () => {
    const reply = await entry(path, headers);
    expect(reply.status).toBe(302);
    expect(reply.headers['location']).toBe(location);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(String(reply.headers['vary'])).toMatch(/Accept-Language/i);
    expect(String(reply.headers['vary'])).toMatch(/X-Edge-Country/i);
    expect(reply.headers['x-robots-tag']).toContain('noindex');
    expect(reply.headers['set-cookie'], 'no cookie, ever').toBeUndefined();
  });
}

test('entry: the rendered rule IS the reference decision, over a grid of countries and Accept-Language values', async () => {
  const countries = [null, 'AZ', 'RU', 'BY', 'KZ', 'GE', 'UA', 'DE', 'TR', 'US'];
  const languages = [
    null,
    'az',
    'az-AZ',
    'ru-RU',
    'en-GB',
    'de',
    'kk,ru;q=0.7',
    'fr, en;q=0.5',
    '*',
    'tr-TR,tr;q=0.9',
    'ENG',
    'es-419, ru',
    'ru;q=0',
    'az;q=0, ru',
    'ru;q=0.0, en;q=0',
    'ru;q=0.5',
  ];
  for (const c of countries)
    for (const l of languages) {
      const reply = await entry('/', {
        ...(c === null ? {} : country(c)),
        ...(l === null ? {} : language(l)),
      });
      expect(reply.headers['location'], `country=${String(c)} language=${String(l)}`).toBe(
        `/${entryLocale({ country: c, acceptLanguage: l })}/`,
      );
    }
  expect(ENTRY.ruCountries).toContain('KZ');
});

test('entry: only the exact `/` is redirected; a locale URL is served as-is from AZ and elsewhere, and other paths are untouched', async () => {
  for (const origin of [country('AZ'), country('RU'), {}]) {
    expect((await entry('/en/', origin)).status, JSON.stringify(origin)).toBe(200);
    expect((await entry('/ru/', origin)).status).toBe(200);
  }
  expect((await entry('/terms/', country('AZ'))).status).not.toBe(302);
  expect((await entry('/en/', country('AZ'))).headers['location']).toBeUndefined();
  expect((await entry('/index.html', country('AZ'))).status, 'not the entry').not.toBe(302);
});

test('entry: pay. app. and ops. have no entry redirect', async () => {
  for (const origin of ['pay', 'app', 'ops'] as const)
    expect(
      (await edgeRequest(origin, '/', { headers: country('AZ') })).headers['location'],
      origin,
    ).toBeUndefined();
});

test('entry: the country header is never written to the access log', async () => {
  await entry('/', { ...country('ZZ'), 'x-edge-country': 'ZZ', ...language('en') });
  await new Promise((done) => setTimeout(done, 750));
  const logs = spawnSync('docker', ['logs', 'prometheus-edge-1'], { encoding: 'utf8' });
  const log = `${logs.stdout}${logs.stderr}`;
  expect(log).toContain('"uri":"/"');
  // the REQUEST header (name and value) is deleted; the response's Vary names the header, which is not a visitor value
  expect(log).not.toContain('ZZ');
  expect(log).not.toMatch(/"X-Edge-Country":\[/i);
});
