import { EVAL_NAMES, type EvalName } from '../evals/index.js';

export interface EvalArgs {
  readonly name: EvalName;
  /** Item ids whose answer is spoiled before the run (a failing control). */
  readonly corrupt: readonly string[];
}

export const EVAL_USAGE = `usage: eval <${EVAL_NAMES.join('|')}> [--corrupt <item id>]...`;

const isEvalName = (value: string | undefined): value is EvalName =>
  EVAL_NAMES.some((name) => name === value);

/** `undefined`: not a command this CLI has (a live run is one of those). */
export function parseEvalArgs(argv: readonly string[]): EvalArgs | undefined {
  const [name, ...rest] = argv;
  if (!isEvalName(name) || rest.length % 2 !== 0) return undefined;
  const corrupt: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    const id = rest[i + 1];
    if (rest[i] !== '--corrupt' || id === undefined) return undefined;
    corrupt.push(id);
  }
  return { name, corrupt };
}
