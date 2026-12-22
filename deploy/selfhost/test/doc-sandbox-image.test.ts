// T8 P6-4: the doc-sandbox is built twice, by the stack's Dockerfile (production) and by `apps/doc-sandbox/Dockerfile` (the dev stack). A preview hash is the key of a VLM cassette, so the two must pin the
// same base and the same packages: this holds them together.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const apkPins = (dockerfile: string): string[] =>
  [...dockerfile.matchAll(/apk add --no-cache ([^\n&]+)/g)]
    .flatMap((m) => (m[1] ?? '').trim().split(/\s+/))
    .sort();

/** The stages of the main file that make the sandbox image: from its build-stage marker to the end. */
const sandboxPart = (main: string): string => main.slice(main.indexOf('AS build-sandbox'));

describe('[ENG-T8 P6-4] the production doc-sandbox image is the dev one, built inside Docker', () => {
  const dev = read('../../../apps/doc-sandbox/Dockerfile');
  const main = sandboxPart(read('../../images/Dockerfile'));
  const base = /FROM node:24-alpine@(sha256:[0-9a-f]{64})/.exec(dev)?.[1] ?? '';

  it('the same pinned packages (five in the image, nss-tools in the build stage) and the same base digest', () => {
    expect(apkPins(main)).toEqual(apkPins(dev));
    expect(apkPins(main)).toHaveLength(6);
    expect(base).not.toBe('');
    expect(main).toContain(`FROM node:24-alpine@${base} AS doc-sandbox`);
  });

  it('needs no prior host build: the dist is compiled in a stage of the same file', () => {
    expect(main).toContain('--from=build-sandbox');
    expect(main).toContain('pnpm --filter "@prometheus/doc-sandbox" build');
  });

  it('CONTROL: a bumped package is seen', () => {
    expect(apkPins(main.replace('qpdf=12.3.2-r0', 'qpdf=12.3.3-r0'))).not.toEqual(apkPins(dev));
  });
});
