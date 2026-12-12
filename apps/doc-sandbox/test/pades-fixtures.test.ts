import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * [T6-M-0][F-10][TC-18 4][TC-22 Q6] The committed PAdES fixtures are the truth: this test checks the BYTES against `fixtures.sha256`
 * and PROVENANCE.md and never regenerates them. It also asserts the Python generator stays a dev-time tool: absent from compose,
 * from every script/CI/deploy file and from the doc-sandbox image build.
 */
const SANDBOX = join(import.meta.dirname, '..');
const REPO = join(SANDBOX, '..', '..');
const DIR = join(import.meta.dirname, 'fixtures', 'pades');
const NAMES = Array.from({ length: 13 }, (_, i) => `F${i + 1}.pdf`);

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

function parseSha256File(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (m === null) throw new Error(`malformed fixtures.sha256 line: ${line}`);
    out.set(m[2] as string, m[1] as string);
  }
  return out;
}

describe('[T6-M-0][F-10] committed PAdES fixtures', () => {
  const pinned = parseSha256File(readFileSync(join(DIR, 'fixtures.sha256'), 'utf8'));

  it('pins exactly F1..F13 and every committed byte matches', () => {
    expect([...pinned.keys()].sort()).toEqual([...NAMES].sort());
    for (const name of NAMES) expect(sha(readFileSync(join(DIR, name))), name).toBe(pinned.get(name));
  });

  it('no PDF sits in the directory unpinned', () => {
    const onDisk = readdirSync(DIR).filter((f) => f.endsWith('.pdf'));
    expect(onDisk.sort()).toEqual([...NAMES].sort());
  });

  it('CONTROL: a single flipped byte is detected', () => {
    const bytes = new Uint8Array(readFileSync(join(DIR, 'F1.pdf')));
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    expect(sha(bytes)).not.toBe(pinned.get('F1.pdf'));
  });

  it('PROVENANCE.md carries the same sha256 for every fixture (drift between the two records is a failure)', () => {
    const prov = readFileSync(join(DIR, 'PROVENANCE.md'), 'utf8');
    for (const name of NAMES) {
      const cell = new RegExp(`^\\|\\s*${name.replace('.', '\\.')}\\s*\\|`);
      const row = prov.split('\n').find((l) => cell.test(l));
      expect(row, `${name} row`).toBeDefined();
      expect(row, name).toContain(pinned.get(name));
    }
    expect(prov).toMatch(/python:3\.12-slim@sha256:[0-9a-f]{64}/);
    expect(prov).toContain('pyhanko 0.38.2');
  });

  it('generator inputs recorded in PROVENANCE.md match the committed generator files', () => {
    const prov = readFileSync(join(DIR, 'PROVENANCE.md'), 'utf8');
    for (const f of ['Dockerfile', 'requirements.txt', 'generate.py', 'pki/certomancer.yml']) {
      expect(prov, f).toContain(`${sha(readFileSync(join(DIR, 'generate', f)))}  ${f}`);
    }
  });

  it('the generator image pins its base by digest and every requirement by hash; no private key is committed', () => {
    const dockerfile = readFileSync(join(DIR, 'generate', 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^FROM python:3\.12-slim@sha256:[0-9a-f]{64}$/m);
    expect(dockerfile).toContain('--require-hashes');
    const reqs = readFileSync(join(DIR, 'generate', 'requirements.txt'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '' && !l.startsWith('#'));
    expect(reqs.length).toBeGreaterThan(10);
    for (const l of reqs) expect(l, l).toMatch(/^[a-z0-9-]+==[\w.]+ --hash=sha256:[0-9a-f]{64}$/);
    expect(readdirSync(join(DIR, 'generate', 'pki'))).toEqual(['certomancer.yml']);
  });
});

describe('[T6-M-0][F-10][TC-22 Q6] the Python generator never leaves the dev tool', () => {
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const e of readdirSync(dir)) {
      if (e === 'node_modules' || e === 'dist' || e === '.git' || e === '.turbo') continue;
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p, out);
      else out.push(p);
    }
    return out;
  };

  it('the doc-sandbox Dockerfile and container manifest mention no python / pip / pyHanko / fixtures', () => {
    const files = ['Dockerfile', 'package.container.json'].map((f) => readFileSync(join(SANDBOX, f), 'utf8'));
    for (const text of files)
      expect(text).not.toMatch(/python|\bpip\b|pyhanko|certomancer|py3-|fixtures|generate\//i);
  });

  it('compose, deploy, scripts and the root manifest never reference the generator', () => {
    const roots = ['deploy', 'scripts'].map((d) => join(REPO, d)).filter((d) => existsSync(d));
    const files = [join(REPO, 'package.json'), join(REPO, 'turbo.json'), ...roots.flatMap((r) => walk(r))];
    for (const f of files) {
      if (!existsSync(f)) continue;
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/pades-gen|fixtures\/pades\/generate|pyhanko/i);
    }
  });
});
