import type { SERVICE_TABLE } from '../service-table.mjs';

export interface MatrixRow {
  readonly source: string;
  readonly target: string;
  readonly network: string;
  readonly ip: string;
  readonly port: number;
  readonly expected: boolean;
  readonly published: boolean;
  readonly outcome: string;
  readonly ok: boolean;
}
export interface Matrix {
  readonly rows: readonly MatrixRow[];
  readonly red: readonly MatrixRow[];
  readonly crossings: readonly MatrixRow[];
  readonly listeners: readonly string[];
  readonly attachments: readonly string[];
  readonly sources: number;
}
export const LISTENERS: Readonly<Record<string, readonly number[]>>;
export const BINDS: Readonly<Record<string, string>>;
export function networksOf(service: string, table?: typeof SERVICE_TABLE): string[];
export function allowed(
  source: string,
  target: string,
  network: string,
  port: number,
  table?: typeof SERVICE_TABLE,
): boolean;
export function runMatrix(input: {
  readonly project: string;
  readonly probeName: string;
  readonly mode?: 'rehearsal' | 'live';
  readonly image?: string;
}): Matrix;
export const PUBLISHED: Readonly<Record<string, readonly number[]>>;
export const OPEN_NETWORKS: readonly string[];
export const DESKTOP_CROSSINGS: readonly (readonly (string | number)[])[];
export function toleratesCrossings(operatingSystem: string): boolean;
export function publishedCrossing(source: string, target: string, network: string, port: number): boolean;
export function describeRow(row: MatrixRow): string;
