import { readFileSync } from 'node:fs';
import {
  assertDeploymentFactsAgree,
  readPartyFacts,
  ConfigError,
  loadProdCoreConfig,
  type PartyFacts,
} from '@prometheus/config';
import { checkRenderedCompose, type Violation } from '../compose-rules.mjs';
import { configHashEnvironment } from './config-hash.js';
import type { Docker, RunOptions } from './docker.js';
import { SelfhostError } from './errors.js';
import { IMAGE_ROLES, settingKey } from './images.js';
import type { InitState } from './init-state.js';
import { composeFiles, composeHead, type Mode } from './layout.js';
import type { Settings } from './settings.js';

export type Rendered = Record<string, unknown>;
interface RenderedService {
  environment?: Record<string, string | null>;
  mem_limit?: string | number;
  ports?: { target: number; published?: string | number; host_ip?: string }[];
}

const services = (config: Rendered): Record<string, RenderedService> =>
  (config['services'] ?? {}) as Record<string, RenderedService>;

/** The variables the compose files read: the CLI hides them from the founder's own shell so the settings file alone decides. */
export function composeVariableNames(mode: Mode, settingsKeys: readonly string[]): string[] {
  const names = new Set<string>(settingsKeys);
  for (const file of composeFiles(mode))
    for (const match of readFileSync(file, 'utf8').matchAll(/\$\{([A-Z][A-Z0-9_]*)/g))
      names.add(match[1] ?? '');
  return [...names];
}

/**
 * The options of EVERY `docker compose` call that reads the stack definition (up, ps, logs, down, status): the ONE list of variables hidden from the founder's shell (R1 MEDIUM). A shell that exports
 * `PAYMENTS` or `SANDBOX_URL` changes what Compose starts, so the definition the rules checked would not be the one that runs. Nothing else builds a `hideEnv` (a fitness test reads the sources).
 */
export function composeRunOptions(mode: Mode, settings: Settings): RunOptions {
  return {
    // the content of the mounted config files is part of the definition (see config-hash.ts)
    env: configHashEnvironment(mode),
    hideEnv: composeVariableNames(mode, [
      ...settings.entries().map(([key]) => key),
      ...IMAGE_ROLES.map(settingKey),
    ]),
  };
}

/** Placeholders so a render that happens BEFORE the images exist (init, the live-settings check) can still resolve the required image variables. They are never started. */
export const PLACEHOLDER_IMAGES: Readonly<Record<string, string>> = Object.fromEntries(
  IMAGE_ROLES.map((role) => [
    settingKey(role),
    `registry.invalid/prometheus/${role}@sha256:${'0'.repeat(64)}`,
  ]),
);

export interface RenderInput {
  readonly docker: Docker;
  readonly project: string;
  readonly mode: Mode;
  /** The settings file (`up`, `status`), or `undefined` with `variables` carrying the values (`init`, before the file exists). */
  readonly settingsFile?: string;
  readonly variables?: Readonly<Record<string, string>>;
  readonly settingsKeys: readonly string[];
}

/** `docker compose ... config --format json`: every file merged, every variable and anchor resolved. Needs the docker CLI, not the daemon. */
export async function renderCompose(input: RenderInput): Promise<Rendered> {
  const head =
    input.settingsFile === undefined
      ? ['compose', '-p', input.project, ...composeFiles(input.mode).flatMap((file) => ['-f', file])]
      : composeHead(input.project, input.mode, input.settingsFile);
  const result = await input.docker.run([...head, 'config', '--format', 'json'], {
    hideEnv: composeVariableNames(input.mode, input.settingsKeys),
    env: input.variables ?? {},
    timeoutMs: 60_000,
  });
  if (result.code !== 0)
    throw new SelfhostError(
      'COMPOSE_RULES_VIOLATED',
      'Docker Compose could not read the stack definition with these settings.',
      'Check the settings file for a missing or misspelled value, or run pnpm selfhost:init again.',
      result.stderr
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '')
        .slice(-6),
    );
  return JSON.parse(result.stdout) as Rendered;
}

/** The core's environment as Compose resolved it (non-secret by construction: `SECRET_IN_ENVIRONMENT` is a compose rule). */
export function coreEnvironment(config: Rendered): Record<string, string> {
  const environment = services(config)['core']?.environment ?? {};
  return Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, value ?? '']));
}

export function violationLines(violations: readonly Violation[]): string[] {
  return violations.map((v) => `${v.code}${v.service === undefined ? '' : ` (${v.service})`}: ${v.detail}`);
}

/** The rendered-config rules of `compose-rules.mjs`, as a refusal (the table's services and volumes must all be in the definition, and it must have no other). */
export function assertComposeRules(config: Rendered, mode: Mode): void {
  const violations = checkRenderedCompose(config, { mode });
  if (violations.length > 0)
    throw new SelfhostError(
      'COMPOSE_RULES_VIOLATED',
      `The stack definition breaks ${String(violations.length)} safety rule${violations.length === 1 ? '' : 's'}, so nothing was started.`,
      'Undo the change you made to the compose files or the settings file.',
      violationLines(violations),
    );
}

/** The facts of one party as Compose resolved them for it. */
function partyFacts(config: Rendered, service: string): PartyFacts {
  const environment = services(config)[service]?.environment ?? {};
  return readPartyFacts(
    Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, value ?? undefined])),
  );
}

/**
 * The four facts (vendor mode, edge mode, domain, bind address) of the edge, the core and the ops-api must agree with each other (`assertDeploymentFactsAgree`) AND with what `init` recorded:
 * one deployment, one mode for life. Either failure is `DEPLOYMENT_FACTS_MISMATCH`.
 */
export function assertFactsAgree(
  config: Rendered,
  state: Pick<InitState, 'mode' | 'edgeMode' | 'domain'>,
): void {
  const parties = {
    edge: partyFacts(config, 'edge'),
    core: partyFacts(config, 'core'),
    'ops-api': partyFacts(config, 'ops-api'),
  };
  try {
    assertDeploymentFactsAgree(parties);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    throw new SelfhostError(
      'DEPLOYMENT_FACTS_MISMATCH',
      'The edge, the core and the ops-api do not agree on how this deployment runs.',
      'Undo the change you made to the compose files or the settings file.',
      error.issues,
    );
  }
  const seen = parties.core;
  const differences: string[] = [];
  if (seen.vendorMode !== state.mode)
    differences.push(`mode: init recorded ${state.mode}, the stack would run ${seen.vendorMode}`);
  if (seen.edgeMode !== state.edgeMode)
    differences.push(`edge mode: init recorded ${state.edgeMode}, the stack would use ${seen.edgeMode}`);
  if (seen.domain !== state.domain)
    differences.push(`domain: init recorded ${state.domain}, the stack would use ${seen.domain}`);
  if (differences.length > 0)
    throw new SelfhostError(
      'DEPLOYMENT_FACTS_MISMATCH',
      'This stack would run differently from the way it was set up, and one deployment keeps its mode for life.',
      'Put the settings file back as init wrote it, or remove the whole deployment with pnpm selfhost:down --purge-data --confirm prometheus-selfhost and start a new one.',
      differences,
    );
}

/** The sum of the memory limits of the services a render would start, in MiB (for the status page, not a gate). */
export function memoryLimitsMiB(config: Rendered): number {
  let total = 0;
  for (const service of Object.values(services(config))) {
    const bytes = Number(service.mem_limit);
    if (Number.isFinite(bytes)) total += bytes / (1024 * 1024);
  }
  return Math.round(total);
}

/** The ports the stack publishes on the host (the edge's two, and Mailpit's in a rehearsal), from the rendered file. */
export function publishedPorts(config: Rendered): { service: string; port: number; containerPort: number }[] {
  const out: { service: string; port: number; containerPort: number }[] = [];
  for (const [name, service] of Object.entries(services(config)))
    for (const port of service.ports ?? [])
      if (port.published !== undefined)
        out.push({ service: name, port: Number(port.published), containerPort: port.target });
  return out;
}

/** Every value the live-only settings check needs: the problems the real core loader reports, ALL of them at once (it collects its refusals; it does not stop at the first). */
export function liveConfigProblems(coreEnv: Readonly<Record<string, string>>): readonly string[] {
  try {
    loadProdCoreConfig(coreEnv);
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.issues;
    throw error;
  }
}
