/** Exactly one of `guard`, `accepted` (with its `ruling`) and `pending`. */
interface Decision {
  readonly guard?: string;
  readonly accepted?: string;
  readonly ruling?: string;
  readonly pending?: string;
}
export interface OpsWriteSurfaceInventory {
  readonly grants: readonly (Decision & {
    readonly table: string;
    readonly privilege: string;
    readonly columns: readonly string[];
  })[];
  readonly functions: readonly (Decision & { readonly function: string })[];
}
export declare const INVENTORY_FILE: string;
export declare function readInventory(): OpsWriteSurfaceInventory;
export declare function opsWriteSurface(
  query: (sql: string) => string,
  inventory: OpsWriteSurfaceInventory,
): { readonly failures: readonly string[]; readonly pending: readonly string[] };
export declare function assertOpsWriteSurface(
  query: (sql: string) => string,
  inventory?: OpsWriteSurfaceInventory,
): void;
