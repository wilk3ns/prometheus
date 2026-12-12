/** SQLSTATE of a PostgreSQL error raised through `pg`, if any. */
export function pgErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

/** The violated constraint's name of a pg integrity error (`23xxx`), when the driver reports it. */
export function pgErrorConstraint(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('constraint' in error)) return undefined;
  const c = error.constraint;
  return typeof c === 'string' ? c : undefined;
}

export const PG_FOREIGN_KEY_VIOLATION = '23503';
export const PG_INSUFFICIENT_PRIVILEGE = '42501';
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_INVALID_PARAMETER_VALUE = '22023';
