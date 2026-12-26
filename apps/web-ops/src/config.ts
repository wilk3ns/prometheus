/**
 * The back-office's runtime config (ADR-S-T8-04): `/runtime-config.js`, which the edge renders per deployment and index.html loads as its
 * first blocking script. main.tsx reads it before anything renders and shows the cockpit's transport-failure note when it is missing or
 * invalid, so every other reader runs only after a successful read. There are no defaults.
 */
import { readRuntimeConfig, type RuntimeConfig } from '@prometheus/runtime-config';

/** The deployment's public config. Throws `RuntimeConfigError` when `/runtime-config.js` is missing or invalid. */
export const runtimeConfig = (): RuntimeConfig => readRuntimeConfig();
