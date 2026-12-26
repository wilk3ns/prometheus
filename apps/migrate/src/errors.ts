/** The closed set of reasons the migrate one-shot refuses; the entry prints the code, never a secret, and exits 2. */
export type MigrateRefusalCode =
  | 'REHEARSAL_ON_LIVE_DATA'
  | 'ROLE_SETTINGS_MISSING'
  | 'DEV_PASSWORD_STILL_VALID'
  | 'PASSWORD_NOT_APPLIED'
  | 'DEV_LOGIN_PRESENT'
  | 'SECRET_FORMAT'
  | 'COMMAND_INVALID'
  | 'RESTORE_SERVICES_RUNNING'
  | 'RESTORE_ALREADY_OPEN'
  | 'RESTORE_NOTHING_TO_CONFIRM';

export class MigrateRefusal extends Error {
  override readonly name = 'MigrateRefusal';
  constructor(
    readonly code: MigrateRefusalCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}
