// ADR-S-T8-04 / T8 P3: every origin answers its own `/runtime-config.js` with a valid script (the apps refuse to start without it). The local edge serves each origin's file from that
// origin's root, which `scripts/edge/edge.mjs` prepares for all three builds the way the edge image prepares its own.
import { runInNewContext } from 'node:vm';
import { expect, test } from '@playwright/test';
import { parseRuntimeConfig } from '../../../../packages/runtime-config/src/index.ts';
import { edgeRequest } from '../../support/edge-http.ts';
import { EDGE_PORT, type OriginName } from '../../support/edge.ts';

for (const origin of ['public', 'pay', 'app', 'ops'] as const satisfies readonly OriginName[]) {
  test(`${origin}. serves /runtime-config.js as a script that parses to a valid local config, never stored`, async () => {
    const reply = await edgeRequest(origin, '/runtime-config.js');
    expect(reply.status).toBe(200);
    expect(String(reply.headers['content-type'])).toMatch(/javascript/);
    expect(reply.headers['cache-control']).toBe('no-store');
    const scope: { __PROMETHEUS_RUNTIME__?: unknown } = {};
    runInNewContext(reply.body, { globalThis: scope }, { timeout: 1000 });
    const config = parseRuntimeConfig(scope.__PROMETHEUS_RUNTIME__);
    expect(config.domain).toBe('prometheusedu.localhost');
    expect(config.origins.site).toBe(`http://prometheusedu.localhost:${String(EDGE_PORT)}`);
    expect(config.origins.blob).toBe('http://localhost:9000');
  });
}
