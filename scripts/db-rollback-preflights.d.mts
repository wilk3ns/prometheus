export declare const CHECK_0016_SQL: string;
export declare const CHECK_0017_QUERIES: ReadonlyArray<readonly [string, string]>;
export declare const CHECK_0018_QUERIES: ReadonlyArray<readonly [string, string]>;
export declare const CHECK_0021_QUERIES: ReadonlyArray<readonly [string, string]>;
export declare const CHECK_0022_QUERIES: ReadonlyArray<readonly [string, string]>;
export declare const CHECK_0035_QUERIES: ReadonlyArray<readonly [string, string]>;
export declare const CHECK_0037_QUERIES: ReadonlyArray<readonly [string, string]>;
export declare const CHECK_0039_QUERIES: ReadonlyArray<readonly [string, string]>;
export declare const CHECK_0040_QUERIES: ReadonlyArray<readonly [string, string]>;
export declare const PREFLIGHTS: Readonly<
  Record<
    string,
    (
      psql: (database: string, sql: string) => string,
      database: string,
    ) => { code: string; detail: string } | undefined
  >
>;
export declare function runPreflight(
  psql: (database: string, sql: string) => string,
  database: string,
  version: string,
): { code: string; detail: string } | undefined;
export declare function rollbackNotice(
  psql: (database: string, sql: string) => string,
  database: string,
  version: string,
): string | undefined;
export declare function mayRollBack0034(env?: Readonly<Record<string, string | undefined>>): boolean;
export declare function assertMayRollBack0034(env?: Readonly<Record<string, string | undefined>>): void;
