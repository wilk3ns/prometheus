export const TABLE: string;
export const DNS_COUNTER: string;
export const DOCKER_DNS: string;
export const GUARD_PORT: number;
export const BLOCKED_RANGES: readonly string[];
export const PUBLIC_TCP_PORT: number;
export const STORE_PORTS: Readonly<{ postgres: 5432; valkey: 6379; minio: 9000 }>;
export function renderRules(stores: { postgres: string; valkey: string; minio: string }): string;
