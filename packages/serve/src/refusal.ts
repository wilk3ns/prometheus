/** Exit codes of a production entry: a refusal to start is 2, a crash is 1, so a supervisor and the image probe tell them apart. */
export const EXIT_REFUSED = 2;
export const EXIT_CRASHED = 1;

/**
 * A rule the process refuses to start against (a listener rule here: {@link HttpTlsInvalidError}, {@link HttpBindError}). It carries codes and plain messages, never a value, and ends the process with
 * {@link EXIT_REFUSED}. A service's own refusals (configuration, secrets) are mapped by the `describe` function it gives to {@link runEntry}.
 */
export class BootRefusal extends Error {
  override readonly name: string = 'BootRefusal';
  constructor(
    readonly codes: readonly string[],
    readonly issues: readonly string[],
  ) {
    super(issues.join('; '));
  }
}

export interface BootFailure {
  readonly line: Record<string, unknown>;
  readonly code: number;
}

/** What a boot failure becomes for the shared refusals; `undefined` for any other error (the service's own mapping decides). */
export function describeRefusal(service: string, error: unknown): BootFailure | undefined {
  return error instanceof BootRefusal
    ? {
        line: { service, event: 'BOOT_REFUSED', codes: error.codes, issues: error.issues },
        code: EXIT_REFUSED,
      }
    : undefined;
}

/** A crash: one JSON line with the error's name and message, never a stack. */
export function describeCrash(service: string, error: unknown): BootFailure {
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
 * Runs a production entry. A refusal at boot is ONE JSON line naming the codes and never a value, then exit code 2. The process ENDS (`process.exit`); it never lingers on a handle a
 * half-opened runtime left behind, and nothing falls back. `describe` maps the service's own refusals (return `undefined` for an error that is not one).
 */
export function runEntry(
  service: string,
  main: () => Promise<void>,
  describe: (service: string, error: unknown) => BootFailure | undefined = () => undefined,
): void {
  main().catch((error: unknown) => {
    const { line, code } =
      describeRefusal(service, error) ?? describe(service, error) ?? describeCrash(service, error);
    console.error(JSON.stringify(line));
    process.exit(code);
  });
}
