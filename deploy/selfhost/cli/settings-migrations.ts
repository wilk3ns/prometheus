import type { Mode } from './layout.js';
import { SANDBOX_ADDRESS, type Settings } from './settings.js';

/**
 * Settings migrations (T8 P6-1, A1 section 3 step 5): a value that `init` itself wrote in an earlier version and that a later version wants different (a rehearsal's `DOCUMENT_CHECKING=disabled` once
 * the sandbox exists) is changed ONCE, by a numbered migration, and the version is recorded in the init record. A migration changes a value only while it still has the value the old version wrote; a
 * value the founder sets on purpose afterwards is never read again, because the recorded version is already past it.
 *
 * Each migration is a no-op on its own result, so a crash between writing the settings file and recording the version only repeats a change that is already there. Versions run 1, 2, 3, ... with no gap.
 * Tests inject their own lists.
 */
export interface SettingsMigration {
  readonly version: number;
  /** A short name, printed with its changes. */
  readonly name: string;
  /** Changes `settings` in place and returns one plain sentence per value it changed (none when there is nothing to change). */
  apply(settings: Settings, context: { readonly mode: Mode }): readonly string[];
}

/**
 * 1 (T8 P6-4): the sandbox exists now. A rehearsal's `DOCUMENT_CHECKING=disabled` that `init` wrote while it did not becomes `enabled` with the sandbox's address. A live deployment has no such value
 * (it could never start with it), and a founder who sets `disabled` again afterwards is never read again.
 */
const documentCheckingOn: SettingsMigration = {
  version: 1,
  name: 'document checking on',
  apply(settings, { mode }) {
    if (mode !== 'rehearsal' || settings.get('DOCUMENT_CHECKING') !== 'disabled') return [];
    settings.set('DOCUMENT_CHECKING', 'enabled').set('SANDBOX_URL', SANDBOX_ADDRESS);
    return [
      `DOCUMENT_CHECKING was "disabled" (written by an earlier setup, before the document sandbox existed) and is now "enabled", with SANDBOX_URL=${SANDBOX_ADDRESS}. To switch document checking off again, set DOCUMENT_CHECKING=disabled and leave SANDBOX_URL empty; your choice is kept.`,
    ];
  },
};

export const SETTINGS_MIGRATIONS: readonly SettingsMigration[] = [documentCheckingOn];

/** The version a deployment is at once every migration of the list has run. */
export function latestSettingsVersion(migrations: readonly SettingsMigration[]): number {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1)
      throw new Error(
        `settings migrations must be numbered 1, 2, 3 without a gap (found ${String(migration.version)} at position ${String(index + 1)})`,
      );
  });
  return migrations.length;
}

export interface MigrationOutcome {
  /** The version now recorded. */
  readonly version: number;
  /** What was changed, to be printed. */
  readonly notes: readonly string[];
}

/** Runs, in order, the migrations newer than `recorded`; nothing older is read again. */
export function applySettingsMigrations(
  settings: Settings,
  recorded: number,
  migrations: readonly SettingsMigration[],
  mode: Mode,
): MigrationOutcome {
  const latest = latestSettingsVersion(migrations);
  const notes: string[] = [];
  for (const migration of migrations) {
    if (migration.version <= recorded) continue;
    for (const line of migration.apply(settings, { mode }))
      notes.push(`Settings migration ${String(migration.version)} (${migration.name}): ${line}`);
  }
  return { version: Math.max(recorded, latest), notes };
}
