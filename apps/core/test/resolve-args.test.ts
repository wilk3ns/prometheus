import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { UsageError, parseResolveArgs } from '../src/cli/resolve-args.js';

/** [T4-R2][M-s] a usage error never echoes what the operator typed (it may be a pasted bank identifier). */
describe('parseResolveArgs usage errors', () => {
  const base = ['--claim', '--obligation', randomUUID(), '--operator', 'finance.anna'];
  const message = (argv: string[]): string => {
    try {
      parseResolveArgs(argv);
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      return (error as Error).message;
    }
    throw new Error('expected a UsageError');
  };
  const IBAN = 'EE382200221020145685';

  it.each([
    ['an unknown option', [...base, `--${IBAN}`, 'x']],
    ['a stray positional', [...base, IBAN]],
    ['an unknown option with a value', [...base, '--iban', IBAN]],
    ['a string given to a boolean flag', [...base, `--claim=${IBAN}`]],
    ['a bad uuid', ['--claim', '--obligation', IBAN, '--operator', 'finance.anna']],
    [
      'a bad resolution',
      ['--settle', '--obligation', randomUUID(), '--operator', 'a.b.c', '--resolution', IBAN],
    ],
  ])('%s does not echo the input', (_name, argv) => {
    const text = message(argv);
    expect(text).not.toContain(IBAN);
    expect(text).toContain('usage:');
  });

  it('a valid command parses (control)', () => {
    expect(parseResolveArgs(base).action).toBe('CLAIM');
  });
});
