// T8 P6-1 item 4: settings migrations as a mechanism with a recorded version. The real DOCUMENT_CHECKING migration belongs to P6-4; this proves the mechanism with a test migration.
import { describe, expect, it } from 'vitest';
import { Settings } from '../cli/settings.js';
import {
  applySettingsMigrations,
  latestSettingsVersion,
  type SettingsMigration,
} from '../cli/settings-migrations.js';

/** The shape P6-4 will use: change a value only while it still is what an earlier version wrote. */
const FLIP: SettingsMigration = {
  version: 1,
  name: 'documents on',
  apply(settings) {
    if (settings.get('DOCUMENT_CHECKING') !== 'disabled') return [];
    settings.set('DOCUMENT_CHECKING', 'enabled');
    return ['DOCUMENT_CHECKING was disabled (what init wrote), it is now enabled.'];
  },
};
const SECOND: SettingsMigration = {
  version: 2,
  name: 'second',
  apply(settings) {
    if (settings.has('NEW_NAME')) return [];
    settings.set('NEW_NAME', 'x');
    return ['NEW_NAME was added.'];
  },
};
const fresh = (value: string): Settings => new Settings([['DOCUMENT_CHECKING', value]]);

describe('[T8-P6-1 item 4] a value is migrated once; a value set on purpose afterwards stays', () => {
  it('a migration changes what the old version wrote, prints it, and the version moves to its number', () => {
    const settings = fresh('disabled');
    const outcome = applySettingsMigrations(settings, 0, [FLIP], 'rehearsal');
    expect(settings.get('DOCUMENT_CHECKING')).toBe('enabled');
    expect(outcome.version).toBe(1);
    expect(outcome.notes).toEqual([
      'Settings migration 1 (documents on): DOCUMENT_CHECKING was disabled (what init wrote), it is now enabled.',
    ]);
  });

  it('control: once the version is recorded, the founder setting disabled ON PURPOSE stays; without the record the same value is flipped back', () => {
    const decided = fresh('disabled');
    expect(applySettingsMigrations(decided, 1, [FLIP], 'rehearsal')).toEqual({ version: 1, notes: [] });
    expect(decided.get('DOCUMENT_CHECKING')).toBe('disabled');
    // the failing control: a mechanism that did not record the version would undo the founder's choice
    const forgotten = fresh('disabled');
    applySettingsMigrations(forgotten, 0, [FLIP], 'rehearsal');
    expect(forgotten.get('DOCUMENT_CHECKING')).toBe('enabled');
  });

  it('a migration is a no-op on its own result (a crash between the settings write and the record only repeats it)', () => {
    const settings = fresh('disabled');
    applySettingsMigrations(settings, 0, [FLIP, SECOND], 'rehearsal');
    const before = settings.render();
    const again = applySettingsMigrations(settings, 0, [FLIP, SECOND], 'rehearsal');
    expect(settings.render()).toBe(before);
    expect(again.notes).toEqual([]);
    expect(again.version).toBe(2);
  });

  it('only the migrations newer than the recorded version run, in order', () => {
    const settings = fresh('disabled');
    const outcome = applySettingsMigrations(settings, 1, [FLIP, SECOND], 'rehearsal');
    expect(settings.get('DOCUMENT_CHECKING')).toBe('disabled');
    expect(settings.get('NEW_NAME')).toBe('x');
    expect(outcome.version).toBe(2);
  });

  it('control: versions must run 1, 2, 3 with no gap and no repeat', () => {
    expect(latestSettingsVersion([])).toBe(0);
    expect(latestSettingsVersion([FLIP, SECOND])).toBe(2);
    expect(() => latestSettingsVersion([SECOND])).toThrow(/without a gap/);
    expect(() => latestSettingsVersion([FLIP, FLIP])).toThrow(/without a gap/);
  });

  it('a recorded version AHEAD of this program (a newer one ran) is kept, never lowered', () => {
    expect(applySettingsMigrations(fresh('x'), 5, [FLIP], 'live').version).toBe(5);
  });
});
