/**
 * StreamPort: an append-only, length-capped stream in Valkey (ephemeral, NEVER authoritative). The telemetry ingest path (`telemetry:ingest`,
 * MAXLEN 50000) is its one user: the HTTP handler appends, a drain reads a batch, writes it to the database and then deletes what it wrote.
 * Delivery is at least once; the database insert is idempotent on the event id.
 */
export interface StreamEntry {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface StreamPort {
  /** `XADD stream MAXLEN = maxLength * ...`: the oldest entries are dropped once the stream is longer. Returns the entry id. */
  append(stream: string, fields: Readonly<Record<string, string>>, maxLength: number): Promise<string>;
  /** The oldest `count` entries (`XRANGE - + COUNT count`). */
  readOldest(stream: string, count: number): Promise<readonly StreamEntry[]>;
  /** `XDEL`: removes the entries that were written to the database. */
  remove(stream: string, ids: readonly string[]): Promise<void>;
  length(stream: string): Promise<number>;
  close(): Promise<void>;
}
