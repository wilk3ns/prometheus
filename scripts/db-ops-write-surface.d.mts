/** Exactly one of `guard` and `accepted` (with its `ruling`). */
interface Decision {
  readonly guard?: string;
  readonly accepted?: string;
  readonly ruling?: string;
}
export interface OpsWriteSurfaceInventory {
  readonly grants: readonly (Decision & {
    readonly table: string;
    readonly privilege: string;
    readonly columns: readonly string[];
  })[];
  readonly sequences: readonly (Decision & { readonly sequence: string; readonly privilege: string })[];
  readonly functions: readonly (Decision & { readonly function: string })[];
}
export declare const INVENTORY_FILE: string;
export declare function readInventory(): OpsWriteSurfaceInventory;
export declare function withoutSqlComments(body: string): string;
export declare function opsWriteSurface(
  query: (sql: string) => string,
  inventory: OpsWriteSurfaceInventory,
): { readonly failures: readonly string[] };
export declare function assertOpsWriteSurface(
  query: (sql: string) => string,
  inventory?: OpsWriteSurfaceInventory,
): void;
