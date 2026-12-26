import type { SecretsPort } from '@prometheus/infra-ports';
import { resolveBindAddress, type BindProfile } from './bind.js';
import { tlsOnly, type Transport } from './lifecycle.js';
import { loadListenerTls } from './tls.js';

/**
 * THE way a production entry gets its listener: the one bind address and the TLS-only transport, or a refusal (`HTTP_BIND_WILDCARD`, `HTTP_BIND_INVALID`, `HTTP_TLS_INVALID`). It returns no plain
 * transport and takes no switch for one, so a production entry cannot be made to speak HTTP by configuration. The bind is checked first (no I/O), then the two secrets are read.
 */
export async function productionListener(input: {
  readonly service: string;
  readonly profile: BindProfile;
  /** `HTTP_BIND_ADDRESS` as the environment gave it. */
  readonly bindAddress: string | undefined;
  readonly secrets: SecretsPort;
  readonly now?: Date;
}): Promise<{ readonly hostname: string; readonly transport: Transport }> {
  const hostname = resolveBindAddress(input.profile, input.bindAddress);
  const tls = await loadListenerTls({
    secrets: input.secrets,
    serviceName: input.service,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  return { hostname, transport: tlsOnly(tls) };
}
