/**
 * Every expected problem of the founder CLI is a {@link SelfhostError}: a stable code, ONE plain-English sentence and the next step. `main.ts` prints exactly those three things and exits with the
 * code's exit status (ADR-S-T8-08): never a stack trace for something the founder can fix.
 */
export const EXIT = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  precondition: 3,
  unhealthy: 4,
  integrity: 5,
  locked: 6,
} as const;
export type ExitStatus = (typeof EXIT)[keyof typeof EXIT];

export type SelfhostErrorCode =
  | 'USAGE'
  | 'DOCKER_UNAVAILABLE'
  | 'SELFHOST_PORT_IN_USE'
  | 'SELFHOST_MEMORY_LOW'
  | 'SELFHOST_NOT_INITIALISED'
  | 'SELFHOST_LOCKED'
  | 'SELFHOST_UNHEALTHY'
  | 'INIT_STATE_INCONSISTENT'
  | 'INIT_STATE_UNSUPPORTED'
  | 'INIT_LIVE_NEEDS_DOMAIN'
  | 'INIT_INPUT_INVALID'
  | 'DEPLOYMENT_FACTS_MISMATCH'
  | 'COMPOSE_RULES_VIOLATED'
  | 'LIVE_SETTINGS_MISSING'
  | 'SETTINGS_OUTDATED'
  | 'CASSETTE_HASH_MISMATCH'
  | 'IMAGE_DIGEST_CHANGED'
  | 'IMAGE_MISSING_LOCALLY'
  | 'IMAGES_OUTDATED'
  | 'IMAGE_BUILD_FAILED'
  | 'CERT_EXPIRED'
  | 'FILES_TAMPERED'
  | 'MIGRATE_FAILED'
  | 'MINIO_INIT_FAILED'
  | 'SUBNET_IN_USE'
  | 'PURGE_NOT_CONFIRMED'
  | 'PROJECT_NAME_REFUSED'
  | 'TRUST_UNAVAILABLE'
  | 'PASSPHRASE_REFUSED'
  | 'BACKUP_PATH_REFUSED'
  | 'BACKUP_FAILED'
  | 'BACKUP_HASH_MISMATCH'
  | 'BACKUP_DECRYPT_FAILED'
  | 'BACKUP_VERSION_MISMATCH'
  | 'BACKUP_EXPIRED'
  | 'RESTORE_NOT_CONFIRMED'
  | 'RESTORE_TARGET_NOT_EMPTY'
  | 'RESTORE_ERASURES_UNKNOWN'
  | 'RESTORE_FAILED'
  | 'RESTORE_INTERRUPTED'
  | 'RESTORE_ERASURES_STALE'
  | 'RESTORE_ERASURES_UNREADABLE'
  | 'RESTORE_NOTHING_TO_CONFIRM'
  | 'ERASURES_DIR_UNUSABLE'
  | 'PURGE_NEEDS_ERASURES'
  | 'SECRET_NOT_ROTATABLE'
  | 'SECRET_UNKNOWN'
  | 'SECRET_VALUE_REFUSED'
  | 'ROTATION_INTERRUPTED'
  | 'SELFHOST_NOT_RUNNING'
  | 'ADMIN_REFUSED'
  | 'SEED_REFUSED';

const STATUS: Readonly<Record<SelfhostErrorCode, ExitStatus>> = {
  USAGE: EXIT.usage,
  DOCKER_UNAVAILABLE: EXIT.precondition,
  SELFHOST_PORT_IN_USE: EXIT.precondition,
  SELFHOST_MEMORY_LOW: EXIT.precondition,
  SELFHOST_NOT_INITIALISED: EXIT.precondition,
  SELFHOST_LOCKED: EXIT.locked,
  SELFHOST_UNHEALTHY: EXIT.unhealthy,
  INIT_STATE_INCONSISTENT: EXIT.integrity,
  INIT_STATE_UNSUPPORTED: EXIT.precondition,
  INIT_LIVE_NEEDS_DOMAIN: EXIT.usage,
  INIT_INPUT_INVALID: EXIT.usage,
  DEPLOYMENT_FACTS_MISMATCH: EXIT.precondition,
  COMPOSE_RULES_VIOLATED: EXIT.precondition,
  LIVE_SETTINGS_MISSING: EXIT.precondition,
  SETTINGS_OUTDATED: EXIT.precondition,
  CASSETTE_HASH_MISMATCH: EXIT.integrity,
  IMAGE_DIGEST_CHANGED: EXIT.precondition,
  IMAGE_MISSING_LOCALLY: EXIT.precondition,
  IMAGES_OUTDATED: EXIT.precondition,
  IMAGE_BUILD_FAILED: EXIT.precondition,
  CERT_EXPIRED: EXIT.precondition,
  FILES_TAMPERED: EXIT.integrity,
  MIGRATE_FAILED: EXIT.unhealthy,
  MINIO_INIT_FAILED: EXIT.unhealthy,
  SUBNET_IN_USE: EXIT.precondition,
  PURGE_NOT_CONFIRMED: EXIT.usage,
  PROJECT_NAME_REFUSED: EXIT.usage,
  TRUST_UNAVAILABLE: EXIT.precondition,
  PASSPHRASE_REFUSED: EXIT.usage,
  BACKUP_PATH_REFUSED: EXIT.usage,
  BACKUP_FAILED: EXIT.precondition,
  BACKUP_HASH_MISMATCH: EXIT.integrity,
  BACKUP_DECRYPT_FAILED: EXIT.integrity,
  BACKUP_VERSION_MISMATCH: EXIT.integrity,
  BACKUP_EXPIRED: EXIT.integrity,
  RESTORE_NOT_CONFIRMED: EXIT.usage,
  RESTORE_TARGET_NOT_EMPTY: EXIT.integrity,
  RESTORE_ERASURES_UNKNOWN: EXIT.precondition,
  RESTORE_FAILED: EXIT.unhealthy,
  RESTORE_INTERRUPTED: EXIT.locked,
  RESTORE_ERASURES_STALE: EXIT.precondition,
  RESTORE_ERASURES_UNREADABLE: EXIT.integrity,
  RESTORE_NOTHING_TO_CONFIRM: EXIT.usage,
  ERASURES_DIR_UNUSABLE: EXIT.precondition,
  PURGE_NEEDS_ERASURES: EXIT.precondition,
  SECRET_NOT_ROTATABLE: EXIT.usage,
  SECRET_UNKNOWN: EXIT.usage,
  SECRET_VALUE_REFUSED: EXIT.usage,
  ROTATION_INTERRUPTED: EXIT.precondition,
  SELFHOST_NOT_RUNNING: EXIT.precondition,
  ADMIN_REFUSED: EXIT.precondition,
  SEED_REFUSED: EXIT.precondition,
};

export class SelfhostError extends Error {
  override readonly name = 'SelfhostError';
  readonly status: ExitStatus;

  constructor(
    readonly code: SelfhostErrorCode,
    /** ONE plain-English sentence: what is wrong. */
    readonly sentence: string,
    /** What the founder does next. */
    readonly nextStep: string,
    /** Extra lines (a complete list of missing settings, the last log lines): printed under the sentence. */
    readonly details: readonly string[] = [],
  ) {
    super(`${code}: ${sentence}`);
    this.status = STATUS[code];
  }
}

/** The text the terminal gets for a refusal: code, sentence, details, next step. Nothing else. */
export function renderRefusal(error: SelfhostError): string {
  return [
    `Stopped: ${error.code}`,
    error.sentence,
    ...error.details.map((line) => `  ${line}`),
    `Next step: ${error.nextStep}`,
  ].join('\n');
}
