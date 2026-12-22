/**
 * The second, narrow entry of commerce: what the self-hosted restore needs to replay an erasure (`selfhost:restore`), and nothing that starts a workflow engine. The module's index carries the workflow
 * adapters; a one-shot that only erases must not load them.
 */
export { CommerceRunner } from './infra/commerce-runner.js';
export { replayErasureIn, type ReplayedErasure } from './infra/kysely-erasure-store.js';
