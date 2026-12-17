import { existsSync, readFileSync } from 'node:fs';
import { missingRoutes, REQUIRED_SUCCESS_ROUTES, ROUTE_SUCCESS_LOG_ENV } from './route-success.js';

/** `tsx apps/core/test/support/check-route-success.ts <log>`: exit 1 naming every ops-api route that never answered 2xx as the real ops_api_server login in the recorded IT run. */
const file = process.argv[2] ?? process.env[ROUTE_SUCCESS_LOG_ENV];
if (file === undefined || !existsSync(file)) {
  console.error(`route success log not found (pass its path, or set ${ROUTE_SUCCESS_LOG_ENV})`);
  process.exit(2);
}
const missing = missingRoutes(REQUIRED_SUCCESS_ROUTES, readFileSync(file, 'utf8'));
if (missing.length > 0) {
  console.error(
    `ops-api routes with no 2xx in the recorded run (${missing.length}):\n  ${missing.join('\n  ')}`,
  );
  process.exit(1);
}
console.log(
  `route success OK: ${REQUIRED_SUCCESS_ROUTES.length} ops-api routes answered 2xx as the real login`,
);
