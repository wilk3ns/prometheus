import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AiConfig, CoreConfig, OpsApiConfig } from '@prometheus/config';
import type { SecretsPort } from '@prometheus/infra-ports';
import { openCoreRuntime } from '../src/bootstrap.js';
import type { CoreAdapters } from '../src/composition/adapters.js';
import { openOpsApi } from '../src/composition/ops-api.js';

/**
 * [R1 H-1 residual][ADR-S-T8-02] the rehearsal-marker boot check is a REQUIRED parameter of both runtimes. These are TYPE checks (the functions below are never called): `pnpm typecheck` fails with
 * "Unused '@ts-expect-error' directive" if the parameter becomes optional again, and the file fails to compile if a production entry stops passing it. The source checks pin WHICH check the two
 * production entries pass.
 */
declare const config: CoreConfig;
declare const ai: AiConfig;
declare const adapters: CoreAdapters;
declare const opsConfig: OpsApiConfig;
declare const secrets: SecretsPort;

export function noBootChecksIsNotACompilingCoreCall(): void {
  // @ts-expect-error the fourth argument, the boot checks, is required
  void openCoreRuntime(config, ai, adapters);
  // @ts-expect-error the options of the test seams are not a substitute for the boot checks
  void openCoreRuntime(config, ai, adapters, {});
}

export function noBootChecksIsNotACompilingOpsApiCall(): void {
  // @ts-expect-error the third argument, the boot checks, is required
  void openOpsApi(opsConfig, secrets);
}

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const read = (file: string): string => readFileSync(join(SRC, file), 'utf8');

describe('[R1 H-1 residual] the production entries pass the deployment-marker check', () => {
  it('server-prod.ts and ops-server-prod.ts hand the marker check and the restore check of T8 P17.3 to the runtime (the ops-api the one that lets it start before the confirmation), and neither can reach the dev no-op', () => {
    expect(read('server-prod.ts')).toMatch(
      /openCoreRuntime\(\s*config,\s*config\.ai,\s*adapters,\s*allBootChecks\(\s*deploymentMarkerCheck\(config\.deployment\.vendorMode\),\s*restoreCheck\(config\.deployment\.vendorMode\),?\s*\),?\s*\)/,
    );
    expect(read('ops-server-prod.ts')).toMatch(
      /openOpsApi\(\s*config,\s*secrets,\s*nonCoreBootChecks\(deployment\.vendorMode\),?\s*\)/,
    );
    for (const entry of ['server-prod.ts', 'ops-server-prod.ts'])
      expect(read(entry), entry).not.toContain('noBootChecks');
  });

  it('control: the dev entries say so by name instead of leaving the parameter out', () => {
    expect(read('ops-server.ts')).toContain('noBootChecks');
    expect(read('composition/dev.ts')).toContain('noBootChecks');
  });
});
