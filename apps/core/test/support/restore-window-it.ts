/** What the administrator does in a restore, in SQL, on the database `sql` reaches. A window left open would stop every core of that database: `closeAll` in an `afterEach`. */
export function restoreWindows(sql: (text: string) => string) {
  return {
    open: (backupCreatedAt: string): void =>
      void sql(
        `INSERT INTO compliance.restore_window (opened_at, backup_created_at) VALUES (clock_timestamp(), '${backupCreatedAt}')`,
      ),
    confirm: (): void =>
      void sql('UPDATE compliance.restore_window SET confirmed_at = now() WHERE confirmed_at IS NULL'),
    /** `replayed|confirmed` of every row, oldest first. */
    rows: (): string =>
      sql(
        `SELECT coalesce(string_agg((replayed_at IS NOT NULL)::text || '|' || (confirmed_at IS NOT NULL)::text, ',' ORDER BY opened_at), '') FROM compliance.restore_window`,
      ),
    closeAll: (): void => void sql('DELETE FROM compliance.restore_window'),
  };
}
