import { ConfigError } from '@prometheus/config';
import { secretsRefusal } from '@prometheus/infra-adapters/file-secrets';
import {
  describeCrash,
  describeRefusal,
  EXIT_CRASHED,
  EXIT_REFUSED,
  runEntry as runServeEntry,
  type BootFailure,
} from '@prometheus/serve';

export { EXIT_CRASHED, EXIT_REFUSED };

/** What the core's own refusals become (configuration, secrets); `undefined` for any other error. The listener rules (`HTTP_TLS_INVALID`, `HTTP_BIND_*`) are `@prometheus/serve`'s. */
function describeCoreRefusal(service: string, error: unknown): BootFailure | undefined {
  if (error instanceof ConfigError)
    return {
      line: { service, event: 'BOOT_REFUSED', codes: error.codes, issues: error.issues },
      code: EXIT_REFUSED,
    };
  const secrets = secretsRefusal(error);
  if (secrets !== undefined)
    return { line: { service, event: 'BOOT_REFUSED', ...secrets }, code: EXIT_REFUSED };
  return undefined;
}

/** What a boot failure becomes: the one JSON line (codes and messages, never a value) and the exit code. */
export function describeBootFailure(service: string, error: unknown): BootFailure {
  return (
    describeRefusal(service, error) ?? describeCoreRefusal(service, error) ?? describeCrash(service, error)
  );
}

/**
 * Runs a production entry. A refusal at boot (a configuration rule, a secret that may not be read, a listener rule) is ONE JSON line naming the codes and never a value, then exit code 2: a
 * supervisor and the image probe tell "refused to start" (2) from "crashed" (1). The process ENDS (`process.exit`), it never lingers on a handle a half-opened runtime left behind. Nothing falls back.
 */
export function runEntry(service: string, main: () => Promise<void>): void {
  runServeEntry(service, main, describeCoreRefusal);
}
