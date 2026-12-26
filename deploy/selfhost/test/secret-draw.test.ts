import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DRAW_SECRET } from '../cli/secret.js';

const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;

/** The shell that draws a rotated secret, run for real; only `openssl` is replaced, by one that answers from a list. */
function draw(first: string, then: string): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'draw-'));
  try {
    const fake = `openssl() { if [ -e asked ]; then echo '${then}'; else : > asked; echo '${first}'; fi; }`;
    const result = spawnSync('sh', ['-c', `set -eu; ${fake}; ${DRAW_SECRET}`], {
      cwd: dir,
      encoding: 'utf8',
    });
    return { status: result.status, out: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!hasSh)('[T8 R2 1d] a rotated secret is never one the reader takes for a placeholder', () => {
  it('a draw that would read as dev_... is drawn again, in the base64url alphabet and without padding', () => {
    expect(draw('dev/AAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'ab+cd/EFGHIJKLMNOPQRSTUVWXYZ012=')).toEqual({
      status: 0,
      out: 'ab-cd_EFGHIJKLMNOPQRSTUVWXYZ012',
    });
  });

  it('[ENG-T8 P17.0] a draw that would begin with `-` is drawn again: a program takes such an argument for an option', () => {
    expect(draw('+/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'ordinaryAAAAAAAAAAAAAAAAAAAAAAAA')).toEqual({
      status: 0,
      out: 'ordinaryAAAAAAAAAAAAAAAAAAAAAAAA',
    });
  });

  it('CONTROL: an ordinary first draw is the value', () => {
    expect(draw('ordinaryAAAAAAAAAAAAAAAAAAAAAAAA', 'other').out).toBe('ordinaryAAAAAAAAAAAAAAAAAAAAAAAA');
  });

  it('a failing openssl ends the script instead of looping', () => {
    const result = spawnSync('sh', ['-c', `set -eu; openssl() { return 1; }; ${DRAW_SECRET}`], {
      timeout: 10_000,
    });
    expect(result.status).not.toBe(0);
    expect(result.signal).toBeNull();
  });
});
