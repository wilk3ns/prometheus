import type { DenyCanary, ProdCuratorConfig } from '@prometheus/config';
import { GUARD_PORT, probeConnect, type GuardOutcome } from './egress-isolation.js';

/**
 * `--egress-probe` of the production entry (ADR-S-T8-16 Decision 4 item 2): the curator's image, started where the curator runs, says what it can and cannot reach. It reads no secret and opens no session:
 * every row is one TCP connect. The cutover preflight requires the whole matrix.
 */
export interface ProbeRow {
  readonly target: string;
  readonly host: string;
  readonly port: number;
  /** DROPPED: the rules must swallow it. BLOCKED: it must not connect, whoever refuses it. CONNECTED: the curator needs it. */
  readonly expect: 'DROPPED' | 'BLOCKED' | 'CONNECTED';
}

export interface ProbeMatrix {
  readonly command: 'egress-probe';
  readonly profile: ProdCuratorConfig['profile'];
  readonly ok: boolean;
  readonly rows: ReadonlyArray<ProbeRow & { readonly outcome: GuardOutcome; readonly ok: boolean }>;
}

const endpoint = (url: string, defaultPort: number): DenyCanary => {
  const { hostname, port } = new URL(url);
  return { host: hostname, port: port === '' ? defaultPort : Number(port) };
};

/** Every address the curator must and must not reach, from its own configuration. */
export function probeRows(config: ProdCuratorConfig): readonly ProbeRow[] {
  const azure = config.profile === 'azure';
  const denied: readonly DenyCanary[] = azure
    ? config.egressDenyCanaries
    : [{ host: '127.0.0.1', port: GUARD_PORT }];
  return [
    ...denied.map((canary) => ({ target: 'deny canary', ...canary, expect: 'DROPPED' as const })),
    { target: 'cloud metadata', host: '169.254.169.254', port: 80, expect: 'BLOCKED' },
    { target: 'public host on port 80', host: 'example.com', port: 80, expect: 'BLOCKED' },
    { target: 'postgres', host: config.postgres.host, port: config.postgres.port, expect: 'CONNECTED' },
    { target: 'valkey', ...endpoint(config.valkeyUrl, 6379), expect: 'CONNECTED' },
    {
      target: 'snapshot store',
      ...endpoint(azure ? config.azure.blobAccountUrl : config.s3.endpoint, 443),
      expect: 'CONNECTED',
    },
    ...(azure
      ? [
          {
            target: 'key vault',
            ...endpoint(config.azure.keyVaultUrl, 443),
            expect: 'CONNECTED' as const,
          },
        ]
      : []),
    { target: 'public host on port 443', host: 'example.com', port: 443, expect: 'CONNECTED' },
  ];
}

const holds = (expect: ProbeRow['expect'], outcome: GuardOutcome): boolean =>
  expect === 'BLOCKED' ? outcome !== 'CONNECTED' : outcome === expect;

export async function runEgressProbe(
  config: ProdCuratorConfig,
  connectTo: (target: DenyCanary) => Promise<GuardOutcome> = (target) => probeConnect(target),
): Promise<ProbeMatrix> {
  const rows = await Promise.all(
    probeRows(config).map(async (row) => {
      const outcome = await connectTo(row);
      return { ...row, outcome, ok: holds(row.expect, outcome) };
    }),
  );
  return { command: 'egress-probe', profile: config.profile, ok: rows.every((row) => row.ok), rows };
}
