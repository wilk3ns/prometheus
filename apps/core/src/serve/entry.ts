import { ConfigError } from '@prometheus/config';
import { SecretAccessError, SecretsLocationUnavailableError } from '@prometheus/infra-adapters/file-secrets';
import { SecretFormatError, SecretNotFoundError } from '@prometheus/infra-ports';

/** The container interface: the production services listen on all of it, and the compose file publishes none of them (only the edge is published). */
export const CONTAINER_BIND = '0.0.0.0';

export const EXIT_REFUSED = 2;
export const EXIT_CRASHED = 1;

/** What a boot failure becomes: the one JSON line (codes and messages, never a value) and the exit code. */
export function describeBootFailure(
  service: string,
  error: unknown,
): { readonly line: Record<string, unknown>; readonly code: number } {
  if (error instanceof ConfigError)
    return {
      line: { service, event: 'BOOT_REFUSED', codes: error.codes, issues: error.issues },
      code: EXIT_REFUSED,
    };
  if (error instanceof SecretAccessError)
    return {
      line: { service, event: 'BOOT_REFUSED', codes: [error.code], issues: [error.message] },
      code: EXIT_REFUSED,
    };
  if (error instanceof SecretsLocationUnavailableError)
    return {
      line: { service, event: 'BOOT_REFUSED', codes: [error.code], issues: [error.message] },
      code: EXIT_REFUSED,
    };
  if (error instanceof SecretFormatError)
    return {
      line: { service, event: 'BOOT_REFUSED', codes: [error.code], issues: [error.message] },
      code: EXIT_REFUSED,
    };
  if (error instanceof SecretNotFoundError)
    return {
      line: { service, event: 'BOOT_REFUSED', codes: ['SECRET_MISSING'], issues: [error.message] },
      code: EXIT_REFUSED,
    };
  return {
    line: {
      service,
      event: 'BOOT_FAILED',
      error: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown',
    },
    code: EXIT_CRASHED,
  };
}

/**
 * Runs a production entry. A refusal at boot (a configuration rule, a secret that may not be read) is ONE JSON line naming the codes and never a value, then exit code 2: a supervisor and the image
 * probe tell "refused to start" (2) from "crashed" (1). The process ENDS (`process.exit`), it never lingers on a handle a half-opened runtime left behind. Nothing falls back.
 */
export function runEntry(service: string, main: () => Promise<void>): void {
  main().catch((error: unknown) => {
    const { line, code } = describeBootFailure(service, error);
    console.error(JSON.stringify(line));
    process.exit(code);
  });
}
