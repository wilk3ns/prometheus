import { ConfigError } from '@prometheus/config';
import { EdgeConfigError } from '@prometheus/edge-render/errors.mjs';
import { RuntimeConfigError } from '@prometheus/runtime-config';

/** The edge's own refusal: every violated rule of one start, so the operator sees them all at once (the same shape as the core's `ConfigError`). */
export class EdgeRefusal extends Error {
  override readonly name = 'EdgeRefusal';
  readonly codes: readonly string[];
  constructor(
    readonly issues: readonly string[],
    codes: readonly string[],
  ) {
    super(`edge refused to start:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.codes = [...new Set(codes)];
  }
}

/** Collects `code: detail` issues while a start is being checked; `throwIfAny` raises them as one refusal. */
export class Issues {
  private readonly issues: string[] = [];
  private readonly found: string[] = [];

  add(code: string, detail: string): void {
    this.issues.push(`${code}: ${detail}`);
    this.found.push(code);
  }

  /** Takes over what a shared config rule (`loadDeployment`, `resolveImprint`) collected. */
  absorb(run: () => void): void {
    try {
      run();
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      this.issues.push(...error.issues);
      this.found.push(...(error.codes.length > 0 ? error.codes : ['EDGE_CONFIG_INVALID']));
    }
  }

  get any(): boolean {
    return this.issues.length > 0;
  }

  throwIfAny(): void {
    if (this.any) throw new EdgeRefusal(this.issues, this.found);
  }
}

export const EXIT_REFUSED = 2;
export const EXIT_CRASHED = 1;

/** One JSON line for the log and the exit code of a failed start: 2 for a refusal (an input is wrong; a supervisor must not loop on it), 1 for anything else. */
export function describeBootFailure(error: unknown): { line: Record<string, unknown>; code: number } {
  if (error instanceof EdgeRefusal)
    return {
      line: { service: 'edge', event: 'BOOT_REFUSED', codes: error.codes, issues: error.issues },
      code: EXIT_REFUSED,
    };
  if (error instanceof ConfigError)
    return {
      line: {
        service: 'edge',
        event: 'BOOT_REFUSED',
        codes: error.codes.length > 0 ? error.codes : ['EDGE_CONFIG_INVALID'],
        issues: error.issues,
      },
      code: EXIT_REFUSED,
    };
  if (error instanceof EdgeConfigError)
    return {
      line: { service: 'edge', event: 'BOOT_REFUSED', codes: [error.code], issues: [error.message] },
      code: EXIT_REFUSED,
    };
  if (error instanceof RuntimeConfigError)
    return {
      line: {
        service: 'edge',
        event: 'BOOT_REFUSED',
        codes: ['EDGE_RUNTIME_CONFIG_INVALID'],
        // the field, never its value
        issues: [`EDGE_RUNTIME_CONFIG_INVALID: ${error.message}`],
      },
      code: EXIT_REFUSED,
    };
  return {
    line: {
      service: 'edge',
      event: 'BOOT_FAILED',
      error: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown',
    },
    code: EXIT_CRASHED,
  };
}
