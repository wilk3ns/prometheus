import type { Mode } from './layout.js';
import type { Settings } from './settings.js';

/**
 * Settings migrations (T8 P6-1, A1 section 3 step 5): a value that `init` itself wrote in an earlier version and that a later version wants different (a rehearsal's `DOCUMENT_CHECKING=disabled` once
 * the sandbox exists) is changed ONCE, by a numbered migration, and the version is recorded in the init record. A migration changes a value only while it still has the value the old version wrote; a
 * value the founder sets on purpose afterwards is never read again, because the recorded version is already past it.
 *
 * Each migration is a no-op on its own result, so a crash between writing the settings file and recording the version only repeats a change that is already there. Versions run 1, 2, 3, ... with no gap.
 * The list below is empty until a part needs one (P6-4 adds the first); tests inject their own.
 */
export interface SettingsMigration {
  readonly version: number;
  /** A short name, printed with its changes. */
  readonly name: string;
  /** Changes `settings` in place and returns one plain sentence per value it changed (none when there is nothing to change). */
  apply(settings: Settings, context: { readonly mode: Mode }): readonly string[];
}

export const SETTINGS_MIGRATIONS: readonly SettingsMigration[] = [];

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
