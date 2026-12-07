import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * [T6-M-0][F-10][TC-22 Q6][TC-23] The BUILT doc-sandbox image carries no Python toolchain and no PAdES generator (the fixtures are
 * made outside it and only read by the probe), and ships the empty read-only NSS database pdfsig runs against. Needs the image
 * (`docker compose build doc-sandbox`); touches no running service.
 */
const IMAGE = process.env['PADES_PROBE_IMAGE'] ?? 'prometheus/doc-sandbox:local';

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

describe('[T6-M-0][F-10][TC-23 gate vi] the baked NSS database', () => {
  it('certutil is NOT in the final image (build stage only)', () => {
    expect(run('command -v certutil; true')).toBe('');
  });

  it('holds exactly the three NSS files, none writable, all readable by the sandbox uid', () => {
    expect(run('ls /opt/pdfsig-nssdb')).toBe('cert9.db\nkey4.db\npkcs11.txt');
    expect(run('find /opt/pdfsig-nssdb -perm /222 | wc -l')).toBe('0');
    expect(run('id -u; cat /opt/pdfsig-nssdb/cert9.db > /dev/null && echo readable')).toBe('10001\nreadable');
  });
});
