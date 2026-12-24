// M-B5 M-36: the H-5 invariant ("what is sent is true only if the box on screen is ticked right now") holds by construction only while
// every consent goes through one of the three shared boxes, which report `false` at mount and own their state:
//   apps/web-app/src/checkout/ConsentRow.tsx (`ConsentRow`), packages/ui-tokens/src/primitives/field.tsx (`ConsentCheckbox`),
//   apps/web-public/src/pay/PayApp.tsx (`ConsentCard`).
// Two rules over the student and parent surfaces (web-app, web-public): (1) no checkbox outside those components; (2) every module that
// sends a copy hash renders one of them, or is a declared helper whose consumer does; a new, unclassified sender fails. Failing controls
// run the same checker on synthetic sources.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');
const SCOPES = ['apps/web-app/src', 'apps/web-public/src'];

/** The components that own a consent box, and the function body each may hold its checkbox in. */
const BOX_HOMES: Readonly<Record<string, string | null>> = {
  'apps/web-app/src/checkout/ConsentRow.tsx': 'export function ConsentRow(',
  'packages/ui-tokens/src/primitives/field.tsx': null,
  'apps/web-public/src/pay/PayApp.tsx': 'function ConsentCard(',
};
/** A module that renders a box: it imports one of the components (or is the home of one). */
const RENDERS_BOX = /\bConsentRow\b|\bConsentCheckbox\b|\bfunction ConsentCard\(/;
/** Sending a copy hash: the COPY-U1 entry hash, the attestation builder, or the wire field. */
const SENDS_HASH = /\.sha256\[|\battestationsFor\(|\bcopy_sha256\b/;
/** Hash helpers whose only consumers render the box (helper -> consumer). */
const HELPERS: Readonly<Record<string, string>> = {
  'apps/web-app/src/applications/checklist.ts': 'apps/web-app/src/applications/ApplicationsView.tsx',
  'apps/web-app/src/applications/stage-api.ts': 'apps/web-app/src/applications/Stage.tsx',
};
/**
 * Hash senders with no box, by design (a notice is shown and acknowledged, nothing is consented to): the AI disclosure of the intake
 * (legal/01 Art. 50) and the minor notice, at the Profile Gate and when a correction makes it owed (ENG-T8 M-10).
 */
const NO_BOX: ReadonlySet<string> = new Set([
  'apps/web-app/src/intake/api.ts',
  'apps/web-app/src/gate/binding.ts',
  'apps/web-app/src/portal/MinorReack.tsx',
]);

type Sources = ReadonlyMap<string, string>;

const CHECKBOX = /type=["']checkbox["']|type:\s*["']checkbox["']/g;

/** The body of `fn` in `text` (brace-matched from its first `{`), or '' when absent. */
function bodyOf(text: string, fn: string): string {
  const start = text.indexOf(fn);
  if (start < 0) return '';
  const open = text.indexOf('{', text.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && (depth -= 1) === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

export function consentViolations(sources: Sources): string[] {
  const out: string[] = [];
  for (const [file, text] of sources) {
    const boxes = text.match(CHECKBOX)?.length ?? 0;
    if (boxes > 0) {
      const home = BOX_HOMES[file];
      if (home === undefined) out.push(`${file}: a checkbox outside the shared consent boxes`);
      else if (home !== null && (bodyOf(text, home).match(CHECKBOX)?.length ?? 0) !== boxes)
        out.push(
          `${file}: a checkbox outside ${home.replace('export ', '').replace('function ', '').replace('(', '')}`,
        );
    }
    if (!SENDS_HASH.test(text) || NO_BOX.has(file) || RENDERS_BOX.test(text)) continue;
    const consumer = HELPERS[file];
    if (consumer === undefined)
      out.push(`${file}: sends a copy hash but renders no shared consent box (classify it here)`);
    else if (!RENDERS_BOX.test(sources.get(consumer) ?? ''))
      out.push(`${file}: its consumer ${consumer} renders no shared consent box`);
  }
  return out;
}

function walk(dir: string, into: Map<string, string>): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, into);
    else if (/\.(tsx?|astro)$/.test(name))
      into.set(relative(ROOT, path).split('\\').join('/'), readFileSync(path, 'utf8'));
  }
}

describe('M-36 consent boxes (fitness)', () => {
  it('the real repository: no checkbox outside the shared boxes, every copy-hash sender renders one', () => {
    const sources = new Map<string, string>();
    for (const scope of SCOPES) walk(join(ROOT, scope), sources);
    sources.set(
      'packages/ui-tokens/src/primitives/field.tsx',
      readFileSync(join(ROOT, 'packages/ui-tokens/src/primitives/field.tsx'), 'utf8'),
    );
    // the scan saw the surfaces it is about (an empty walk would pass vacuously)
    for (const file of ['apps/web-app/src/checkout/CheckoutView.tsx', 'apps/web-public/src/pay/PayApp.tsx'])
      expect(sources.has(file), file).toBe(true);
    expect(consentViolations(sources)).toEqual([]);
  });

  it('failing controls: a raw checkbox, a second box beside ConsentCard, a sender without a box, a helper whose consumer has none', () => {
    const sources = new Map<string, string>([
      [
        'apps/web-app/src/x/RawConsent.tsx',
        'export const A = () => <input type="checkbox" onChange={tick} />;',
      ],
      [
        'apps/web-public/src/pay/PayApp.tsx',
        'function ConsentCard() { return <input type="checkbox" />; }\nexport const B = () => <input type="checkbox" />;',
      ],
      [
        'apps/web-app/src/x/send.ts',
        "export const body = { copy_key: k, copy_sha256: ENTRIES[k].sha256['en'] };",
      ],
      ['apps/web-app/src/applications/stage-api.ts', "export const c = () => ENTRIES[k].sha256['en'];"],
      ['apps/web-app/src/applications/Stage.tsx', 'export const S = () => <div />;'],
    ]);
    const found = consentViolations(sources);
    expect(found).toHaveLength(4);
    expect(found.join('\n')).toContain('RawConsent.tsx: a checkbox outside');
    expect(found.join('\n')).toContain('PayApp.tsx: a checkbox outside ConsentCard');
    expect(found.join('\n')).toContain('send.ts: sends a copy hash');
    expect(found.join('\n')).toContain('stage-api.ts: its consumer');
    // control of the controls: the same sources made right pass
    const fixed = new Map(sources);
    fixed.delete('apps/web-app/src/x/RawConsent.tsx');
    fixed.set(
      'apps/web-public/src/pay/PayApp.tsx',
      'function ConsentCard() { return <input type="checkbox" />; }',
    );
    fixed.set(
      'apps/web-app/src/x/send.ts',
      "import { ConsentRow } from '../checkout/ConsentRow';\nconst h = ENTRIES[k].sha256['en'];",
    );
    fixed.set(
      'apps/web-app/src/applications/Stage.tsx',
      "import { ConsentRow } from '../checkout/ConsentRow';",
    );
    expect(consentViolations(fixed)).toEqual([]);
  });
});
