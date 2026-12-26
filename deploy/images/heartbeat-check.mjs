// The health script of the curator image (no listener, so no HTTP probe): healthy while the heartbeat file the serving process rewrites is younger than the limit. The path is the one of
// `apps/wiki-curator/src/ops/heartbeat.ts` (a unit test compares the two).
import { statSync } from 'node:fs';

const HEARTBEAT_PATH = '/tmp/curator.heartbeat';
const MAX_AGE_MS = 120_000;

try {
  process.exit(Date.now() - statSync(HEARTBEAT_PATH).mtimeMs <= MAX_AGE_MS ? 0 : 1);
} catch {
  process.exit(1);
}
