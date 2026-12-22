import type { Server } from 'node:net';

export const MAX_STREAM_BYTES: number;
export const IDLE_TIMEOUT_MS: number;
export const MAX_CONNECTIONS: number;

export type FilterResult =
  | { readonly forward: Buffer[]; readonly violation?: undefined }
  | { readonly forward?: undefined; readonly violation: 'COMMAND' | 'OVERSIZE' | 'TRAILING' };

export function createRequestFilter(maxStreamBytes?: number): { push(data: Buffer): FilterResult };

export interface GuardOptions {
  readonly upstreamHost: string;
  readonly upstreamPort: number;
  readonly maxStreamBytes?: number;
  readonly idleTimeoutMs?: number;
  readonly maxConnections?: number;
  readonly log?: (reason: string) => void;
}

export function createGuard(options: GuardOptions): Server;
