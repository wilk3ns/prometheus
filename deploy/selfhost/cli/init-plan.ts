import { SelfhostError } from './errors.js';
import { factDifferences, type EdgeMode, type InitState } from './init-state.js';
import { STATE_VOLUME, type Mode } from './layout.js';
import { judgeManifest, type Inspected } from './manifest.js';
import { DEFAULT_HTTPS_PORT, REHEARSAL_DOMAIN } from './settings.js';

/** What the founder asked for. A fact left out means "whatever this deployment already is" (a first init fills in the rehearsal defaults). */
export interface InitFlags {
  readonly mode?: Mode;
  readonly edgeMode?: EdgeMode;
  readonly domain?: string;
  readonly httpsPort?: number;
  readonly httpPort?: number;
  readonly mailpitPort?: number;
  /** Where the exports of the erasure record go; it may change during the life of a deployment. */
  readonly erasuresDir?: string;
}

export interface ResolvedFacts {
  readonly mode: Mode;
  readonly edgeMode: EdgeMode;
  readonly domain: string;
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** The facts of a FIRST init: rehearsal on `prometheusedu.localhost` unless `--no-rehearsal` names a real domain and a real edge. */
export function resolveFirstFacts(flags: InitFlags): ResolvedFacts {
  const mode = flags.mode ?? 'rehearsal';
  if (mode === 'rehearsal') {
    const domain = (flags.domain ?? REHEARSAL_DOMAIN).toLowerCase();
    const edgeMode = flags.edgeMode ?? 'localhost';
    if (edgeMode !== 'localhost')
      throw new SelfhostError(
        'INIT_INPUT_INVALID',
        `A rehearsal always runs on this computer, so the edge mode must be localhost, not ${edgeMode}.`,
        'Leave --edge-mode out, or create a live deployment with --no-rehearsal.',
      );
    if (!HOSTNAME.test(domain) || !(domain === 'localhost' || domain.endsWith('.localhost')))
      throw new SelfhostError(
        'INIT_INPUT_INVALID',
        `A rehearsal domain must be localhost or end in .localhost, and "${domain}" does not.`,
        `Use the default (${REHEARSAL_DOMAIN}) or another name ending in .localhost.`,
      );
    return { mode, edgeMode, domain };
  }
  if (flags.domain === undefined || flags.edgeMode === undefined || flags.edgeMode === 'localhost')
    throw new SelfhostError(
      'INIT_LIVE_NEEDS_DOMAIN',
      'A live deployment needs its real domain and an edge mode (acme or cloudflare).',
      'Run pnpm selfhost:init --no-rehearsal --domain <your domain> --edge-mode acme (or cloudflare).',
    );
  const domain = flags.domain.toLowerCase().replace(/\.$/, '');
  if (!HOSTNAME.test(domain) || domain === 'localhost' || domain.endsWith('.localhost'))
    throw new SelfhostError(
      'INIT_INPUT_INVALID',
      `"${flags.domain}" is not a public domain name.`,
      'Give the domain without https:// and without a path, for example prometheusedu.com.',
    );
  return { mode, edgeMode: flags.edgeMode, domain };
}

export function validatePort(name: string, value: number | undefined, fallback: number): number {
  const port = value ?? fallback;
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new SelfhostError(
      'INIT_INPUT_INVALID',
      `${name} must be a port number between 1 and 65535.`,
      `Use for example ${name} ${String(port === DEFAULT_HTTPS_PORT ? 8443 : 8080)}.`,
    );
  return port;
}

export interface Observation {
  /** The labelled volumes that exist. */
  readonly volumes: ReadonlySet<string>;
  /** Volumes named like the stack's own that carry no stack label. */
  readonly unlabelled: readonly string[];
  readonly state: InitState | undefined;
  /** What is on the secret and PKI volumes (empty when none exists). */
  readonly inspected: Inspected;
}

/** What this program declares a deployment to be: its volumes (the table's) and the settings version its migrations lead to. */
export interface PlanTarget {
  readonly volumesFor: (mode: Mode) => readonly string[];
  readonly settingsVersion: number;
}

/** Whether a recorded deployment has anything to upgrade: a volume the table declares and the record does not list, an interrupted upgrade, a settings migration, no folder for the erasure exports yet. Pure: `up` asks it too. */
export function upgradeNeeded(state: InitState, target: PlanTarget): boolean {
  return (
    state.status === 'upgrading' ||
    state.erasuresExportDir === undefined ||
    target.volumesFor(state.mode).some((volume) => !state.volumes.includes(volume)) ||
    state.settingsVersion < target.settingsVersion
  );
}

export type InitPlan =
  | { readonly kind: 'fresh'; readonly facts: ResolvedFacts }
  | { readonly kind: 'resume'; readonly state: InitState }
  | {
      readonly kind: 'verify';
      readonly state: InitState;
      readonly repairs: readonly string[];
      /** Volumes the table declares that the record does not list: created, never a loss. */
      readonly additions: readonly string[];
      /** Something is added, an earlier upgrade was interrupted, or a settings migration is due: the "upgrading" intent is written first. */
      readonly upgrade: boolean;
    };

const inconsistent = (sentence: string, details: readonly string[] = []): SelfhostError =>
  new SelfhostError(
    'INIT_STATE_INCONSISTENT',
    sentence,
    'Do not change these volumes by hand. If this deployment holds nothing you need, remove it completely with pnpm selfhost:down --purge-data --confirm prometheus-selfhost and run pnpm selfhost:init again.',
    details,
  );

/**
 * A volume the record lists and that is absent is a LOSS (R1 S-1): the secrets no longer match each other, or a database or its files are gone, and Compose would silently start a new empty one in
 * its place. `init` and `up` both refuse here, before anything changes.
 */
export function assertRecordedVolumesPresent(state: InitState, present: ReadonlySet<string>): void {
  const lost = state.volumes.filter((volume) => !present.has(volume));
  if (lost.length > 0)
    throw inconsistent(
      'A volume that init created is gone, so the secrets no longer match each other.',
      lost.map((volume) => `volume ${volume}`),
    );
}

/**
 * Decides what `init` and `up` do, from what they SEE. Pure. The invariants: a deployment is one generation (a run never adds files to volumes of another one), one mode for life (a different
 * fact is `DEPLOYMENT_FACTS_MISMATCH`), a half-finished run is either resumed (its own intent record exists) or refused (volumes of unknown origin), never mixed, and the volume set is additive
 * (R1 S-1): a RECORDED volume that is absent is a loss (refused); a volume the table declares that the record does not list is an addition (created).
 */
export function planInit(observation: Observation, flags: InitFlags, target: PlanTarget): InitPlan {
  const { state, volumes } = observation;
  if (observation.unlabelled.length > 0)
    throw inconsistent(
      "Volumes with the stack's names exist but do not belong to it.",
      observation.unlabelled,
    );

  if (state === undefined) {
    const foreign = [...volumes].filter((volume) => volume !== STATE_VOLUME);
    if (foreign.length > 0 || observation.inspected.files.size > 0)
      throw inconsistent(
        'Volumes of this deployment exist, but the record of how they were made is missing.',
        foreign.map((volume) => `volume ${volume}`),
      );
    return { kind: 'fresh', facts: resolveFirstFacts(flags) };
  }

  const requested = {
    mode: flags.mode ?? state.mode,
    edgeMode: flags.edgeMode ?? state.edgeMode,
    domain: flags.domain?.toLowerCase() ?? state.domain,
  };
  const differences = factDifferences(state, requested);
  if (differences.length > 0)
    throw new SelfhostError(
      'DEPLOYMENT_FACTS_MISMATCH',
      'This deployment was set up differently, and one deployment keeps its mode for life.',
      'Keep the existing facts, or remove the whole deployment with pnpm selfhost:down --purge-data --confirm prometheus-selfhost and start a new one.',
      differences,
    );

  if (state.status === 'in_progress') return { kind: 'resume', state };

  assertRecordedVolumesPresent(state, volumes);
  const findings = judgeManifest(state.files, observation.inspected);
  if (findings.missing.length > 0 || findings.contentChanged.length > 0)
    throw inconsistent('Secret files are missing or have been changed since init recorded them.', [
      ...findings.missing.map((path) => `missing: ${path}`),
      ...findings.contentChanged.map((path) => `changed: ${path}`),
    ]);
  const additions = target.volumesFor(state.mode).filter((volume) => !state.volumes.includes(volume));
  // an addition may exist already only because an upgrade that wrote its intent created it before it stopped; with no intent, its origin is unknown (the same rule as volumes with no record at all)
  const strays = additions.filter((volume) => volumes.has(volume));
  if (state.status === 'complete' && strays.length > 0)
    throw inconsistent(
      "A volume exists that this deployment's record does not list, and no upgrade of it is under way, so where it came from is unknown.",
      strays.map((volume) => `volume ${volume}`),
    );
  return {
    kind: 'verify',
    state,
    repairs: findings.permissionsWrong,
    additions,
    upgrade: upgradeNeeded(state, target),
  };
}
