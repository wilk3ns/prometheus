import { describe, expect, it } from 'vitest';
import { helperArguments, type HelperSpec } from '../cli/helper.js';

const spec = (writes: boolean): HelperSpec => ({
  project: 'prometheus-probe-p5c-unit',
  image: 'pgvector/pgvector@sha256:x',
  entrypoint: 'sh',
  args: ['-s'],
  mounts: [{ volume: 'secrets_core', readOnly: !writes }],
  writes,
});

const caps = (args: readonly string[]): string[] =>
  args.flatMap((arg, index) => (args[index - 1] === '--cap-add' ? [arg] : []));

describe('[T8-P5c] helper containers are hardened and get only the capability their job needs', () => {
  it('every helper: no network, read-only root, all capabilities dropped, no new privileges, removed afterwards', () => {
    for (const writes of [true, false]) {
      const args = helperArguments(spec(writes));
      expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual([
        '--network',
        'none',
      ]);
      for (const flag of ['--rm', '--read-only', '--cap-drop']) expect(args).toContain(flag);
      expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
      expect(args).toContain('no-new-privileges:true');
    }
  });

  it("a reader mounts read-only and can read other users' 0400 files (DAC_READ_SEARCH), and can change nothing", () => {
    const args = helperArguments(spec(false));
    expect(caps(args)).toEqual(['DAC_READ_SEARCH']);
    expect(args.some((arg) => arg.endsWith('/vol/secrets_core:ro'))).toBe(true);
  });

  it('control: a writer gets chown, fowner and dac_override and a read-write mount', () => {
    const args = helperArguments(spec(true));
    expect(caps(args)).toEqual(['CHOWN', 'FOWNER', 'DAC_OVERRIDE']);
    expect(args.some((arg) => arg.endsWith('/vol/secrets_core'))).toBe(true);
  });
});
