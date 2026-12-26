export interface ScopeInventory {
  readonly files: readonly { readonly name: string; readonly sha256: string }[];
  readonly env: readonly { readonly name: string; readonly sha256: string; readonly urlPassword: boolean }[];
}
export interface ScopeAccessRow {
  readonly bucket: string;
  readonly op: 'get' | 'list' | 'put' | 'delete';
  /** `null`: the store neither answered nor refused. */
  readonly allowed: boolean | null;
  readonly status: number;
}
export const SCOPE_RUNNER: string;
export const PROBE_BUCKETS: readonly string[];
export const PROBE_OBJECT: string;
export const SEED_SCRIPT: string;
export const UNSEED_SCRIPT: string;
export function parseScope(output: string): {
  readonly inventory: ScopeInventory | undefined;
  readonly access: ScopeAccessRow[];
  readonly publicLink: string | undefined;
};
export function judgeInventory(input: {
  readonly inventory: ScopeInventory | undefined;
  readonly allowedFiles: readonly string[];
  readonly requiredFiles: readonly string[];
  readonly forbidden: readonly { readonly name: string; readonly sha256: string }[];
}): string[];
export function judgeMounts(input: {
  readonly mounts: readonly {
    readonly Type: string;
    readonly Name?: string;
    readonly Source?: string;
    readonly Destination: string;
    readonly RW: boolean;
  }[];
  readonly row: { readonly volumes: readonly { readonly name: string }[]; readonly reads: readonly string[] };
  readonly project: string;
}): string[];
export function judgeAccess(rows: readonly ScopeAccessRow[]): string[];
export function secretHashes(input: {
  readonly project: string;
  readonly volumes: readonly string[];
  readonly image: string;
  readonly name: string;
}): { name: string; sha256: string }[];
export function probeContainer(input: {
  readonly container: string;
  readonly userEnv: string;
  readonly keyFile: string;
}): ReturnType<typeof parseScope> & {
  readonly mounts: Parameters<typeof judgeMounts>[0]['mounts'];
  readonly code: number;
  readonly output: string;
};
