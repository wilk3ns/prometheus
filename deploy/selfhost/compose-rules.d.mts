import type { DeploymentMode, ServiceTable } from './service-table.mjs';
export interface Violation {
  readonly code: string;
  readonly service: string | undefined;
  readonly detail: string;
}
export const LOOPBACK: string;
export const PUBLISHABLE: Readonly<Record<string, readonly number[]>>;
export const OWN_SECRET_VOLUME: Readonly<Record<string, string>>;
export const WRITABLE_BINDS: Readonly<Record<string, string>>;
export const ALLOWED_NETWORKS: Readonly<Record<string, readonly string[]>>;
export const MUST_BE_INTERNAL: readonly string[];
export const MUST_NOT_MASQUERADE: readonly string[];
export const MASQUERADE_OPTION: string;
export const FIXED_LISTENERS: Readonly<Record<string, { readonly network: string; readonly port: number }>>;
export const SHARED_FACTS: readonly string[];
export function seconds(duration: unknown): number;
export interface CheckOptions {
  /** With a mode, every service and volume the table lists for it must be in the definition too. */
  readonly mode?: DeploymentMode;
  /** Tests only: a table other than the real one. */
  readonly table?: ServiceTable;
}
export function checkRenderedCompose(
  config: Readonly<Record<string, unknown>>,
  options?: CheckOptions,
): Violation[];
