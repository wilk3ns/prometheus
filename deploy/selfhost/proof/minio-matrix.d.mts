export interface MatrixRow {
  user: string;
  bucket: string;
  op: string;
  expect: string;
  got: string;
  ok: boolean;
}
interface Options {
  project: string;
  coreImage: string;
  minioImage: string;
  tag?: string;
}
export const BUCKETS: string[];
export const USER_NAMES: Record<string, string>;
export const DEV_POLICY: string;
export function runMatrix(options: Options): {
  rows: MatrixRow[];
  failed: MatrixRow[];
  seeded: boolean;
  exit: { data: number; admin: number };
  output: string;
};
export function runContract(options: Options): {
  lines: string[];
  failed: string[];
  code: number;
  output: string;
};
export function root(options: Omit<Options, 'coreImage'> & { coreImage?: string; script: string }): {
  code: number;
  out: string;
  err: string;
};
export function snapshot(options: Options): string;
export function expiryRules(text: string): Record<string, string[] | null>;
export function overwriteAppPolicy(options: Options & { document: string }): void;
export function sweepProbes(options: Options): void;
export function formatRows(rows: MatrixRow[]): string;
export function readObject(
  options: Omit<Options, 'coreImage'> & {
    coreImage?: string;
    user: 'app' | 'ops-read';
    bucket: string;
    key: string;
  },
): {
  code: number;
  out: string;
  err: string;
};
