import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * [T6-M-0][F-10][TC-22 Q6] The BUILT doc-sandbox image carries no Python toolchain and no PAdES generator: the fixtures are made
 * outside it and only read by the probe. Needs the image (`docker compose build doc-sandbox`); touches no running service.
 */
const IMAGE = 'prometheus/doc-sandbox:local';

const run = (script: string): string =>
  execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'sh', IMAGE, '-c', script], {
    encoding: 'utf8',
  }).trim();

describe('[T6-M-0][F-10] doc-sandbox image has no python / pip / pyhanko', () => {
  it('no interpreter or package manager on PATH', () => {
    expect(
      run(
        'for b in python python3 pip pip3 pyhanko certomancer; do command -v "$b" && echo "FOUND:$b"; done; true',
      ),
    ).toBe('');
  });

  it('no python install, site-packages or pyhanko/certomancer file anywhere in the filesystem', () => {
    const found = run(
      "find / -xdev \\( -iname 'python3*' -o -iname 'site-packages' -o -iname '*pyhanko*' -o -iname '*certomancer*' -o -name 'generate.py' \\) -not -path '/proc/*' 2>/dev/null | head -5; true",
    );
    expect(found).toBe('');
  });

  it('CONTROL: the probe finds a binary that IS there', () => {
    expect(run('command -v qpdf')).toMatch(/qpdf$/);
  });
});
