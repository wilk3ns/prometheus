import type { Mode } from './layout.js';

/**
 * `init.json` on the `init_state` volume: what this deployment IS. One deployment has one mode for life (coordinator ruling M-7): the mode and the domain recorded here are the ones `up`
 * compares every later start against (`DEPLOYMENT_FACTS_MISMATCH`). `in_progress` is the intent record written BEFORE anything else, so a half-finished run is recognised and resumed, never
 * mistaken for volumes of an unknown origin.
 */
export type EdgeMode = 'localhost' | 'acme' | 'cloudflare';

export interface InitState {
  readonly format: 1;
  /** One value per generation: a deployment never mixes the files of two. */
  readonly generation: string;
  readonly status: 'in_progress' | 'complete';
  readonly project: string;
  readonly mode: Mode;
  readonly edgeMode: EdgeMode;
  readonly domain: string;
  readonly createdAt: string;
  readonly completedAt: string | null;
  /** path to hash prefix (`null`: judged by its certificate), set when `status` is `complete`. */
  readonly files: Readonly<Record<string, string | null>>;
}

export function parseInitState(text: string): InitState | undefined {
  if (text.trim() === '') return undefined;
  const raw = JSON.parse(text) as Partial<InitState> | null;
  if (
    raw === null ||
    raw.format !== 1 ||
    typeof raw.generation !== 'string' ||
    (raw.status !== 'in_progress' && raw.status !== 'complete') ||
    typeof raw.project !== 'string' ||
    (raw.mode !== 'rehearsal' && raw.mode !== 'live') ||
    (raw.edgeMode !== 'localhost' && raw.edgeMode !== 'acme' && raw.edgeMode !== 'cloudflare') ||
    typeof raw.domain !== 'string' ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.files !== 'object' ||
    raw.files === null
  )
    throw new Error('init.json is not a format-1 init state');
  return {
    format: 1,
    generation: raw.generation,
    status: raw.status,
    project: raw.project,
    mode: raw.mode,
    edgeMode: raw.edgeMode,
    domain: raw.domain,
    createdAt: raw.createdAt,
    completedAt: raw.completedAt ?? null,
    files: raw.files,
  };
}

export const serialiseInitState = (state: InitState): string => `${JSON.stringify(state, null, 2)}\n`;

/** The facts a request must not change (everything else of the settings, such as a port, may). */
export interface RequestedFacts {
  readonly mode: Mode;
  readonly edgeMode: EdgeMode;
  readonly domain: string;
}

export function factDifferences(
  state: Pick<InitState, 'mode' | 'edgeMode' | 'domain'>,
  requested: RequestedFacts,
): string[] {
  const out: string[] = [];
  if (state.mode !== requested.mode)
    out.push(`mode: this deployment is ${state.mode}, not ${requested.mode}`);
  if (state.edgeMode !== requested.edgeMode)
    out.push(`edge mode: this deployment uses ${state.edgeMode}, not ${requested.edgeMode}`);
  if (state.domain !== requested.domain)
    out.push(`domain: this deployment is ${state.domain}, not ${requested.domain}`);
  return out;
}
