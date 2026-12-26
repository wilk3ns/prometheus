import { describe, expect, it } from 'vitest';
import { MigrateRefusal } from '../src/errors.js';
import { parseCommand } from '../src/restore-window.js';

/** [ENG-T8 P17.3][505 N-1] what the migrate job may be asked to say about a restore; the statements themselves run in restore-window.it.ts. */
const refusal = (argv: readonly string[]): string | undefined => {
  try {
    parseCommand(argv);
    return undefined;
  } catch (error) {
    return error instanceof MigrateRefusal ? error.code : 'OTHER';
  }
};

describe('[ENG-T8 P17.3] the commands of the migrate job', () => {
  it('no argument is the migrations; the two words about a restore are read', () => {
    expect(parseCommand([])).toEqual({ kind: 'migrate' });
    expect(parseCommand(['restore-confirm'])).toEqual({ kind: 'restore-confirm' });
    expect(parseCommand(['restore-open', '2027-01-27T05:00:00+02:00'])).toEqual({
      kind: 'restore-open',
      backupCreatedAt: new Date('2027-01-27T03:00:00Z'),
    });
  });

  it.each([
    ['an unknown word', ['restore']],
    ['no instant', ['restore-open']],
    ['an instant without its offset', ['restore-open', '2027-01-27T03:00:00']],
    ['a day only', ['restore-open', '2027-01-27']],
    ['a day that does not exist', ['restore-open', '2027-13-27T03:00:00Z']],
    ['one argument too many', ['restore-open', '2027-01-27T03:00:00Z', 'x']],
    ['an instant for the confirmation', ['restore-confirm', '2027-01-27T03:00:00Z']],
  ])('CONTROL: %s is refused, never read as "migrate"', (_what, argv) => {
    expect(refusal(argv)).toBe('COMMAND_INVALID');
  });
});
