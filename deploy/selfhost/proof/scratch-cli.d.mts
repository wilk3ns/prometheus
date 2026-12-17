export const SCRATCH: RegExp;
export function assertScratch(project: unknown): string;
export function runScratch(
  tree: string,
  project: string,
  args: readonly string[],
  options?: Record<string, unknown>,
): { code: number; out: string; err: string };
