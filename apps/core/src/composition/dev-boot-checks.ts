import type { BootChecks } from '../serve/boot-checks.js';

/**
 * The dev-test profile's boot checks: none. A local database is not a deployment (it holds no marker and the dev logins), so the dev entries and the integration tests say so by name instead of
 * leaving the parameter out. The dependency rule `prod-entry-never-local` refuses this file to every production entry, directly or transitively.
 */
export const noBootChecks: BootChecks = () => Promise.resolve();
