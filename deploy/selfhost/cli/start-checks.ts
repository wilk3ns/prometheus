import {
  PLACEHOLDER_IMAGES,
  assertComposeRules,
  assertFactsAgree,
  coreEnvironment,
  renderCompose,
  type Rendered,
} from './compose.js';
import { assertCassettesIntact } from './cassettes.js';
import type { Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import { IMAGE_ROLES, resolveImages, settingKey } from './images.js';
import type { InitState } from './init-state.js';
import { CASSETTES_DIR, CASSETTES_LIST, nodeBaseImage, type Mode, type Paths } from './layout.js';
import { liveSettingsMissing } from './live-settings.js';
import { assertPortsFree, type PortCheck, type PortOwner, type PortProbe } from './ports.js';
import {
  assertMemory,
  assertSubnetsFree,
  foreignSubnets,
  measureAvailableMiB,
  measureHeldMiB,
  requestedSubnets,
} from './preflight.js';
import { assertErasuresFolder } from './erasures-folder.js';
import { ERASURES_SETTING, missingExplicitSettings, writeSettings, type Settings } from './settings.js';

/**
 * What must hold before anything of a deployment is started. `up` runs these on its way; a command that REMOVES services in order to start them again (`secret`) runs every one of them first, so it
 * never takes the application down and then finds that it may not bring it back.
 */
export interface StartContext {
  readonly docker: Docker;
  readonly project: string;
  readonly paths: Paths;
  readonly say: (line: string) => void;
  readonly probePort: PortProbe;
  readonly portOwner: PortOwner;
}

/**
 * R1 early read M-13 / M-14: a settings file written before the explicit settings existed lacks their names. That is not a dead end: `init` adds exactly those lines (a rehearsal with the choices it has
 * always used, a live deployment empty) and nothing else, so `up` says so instead of letting Compose fail on a missing variable.
 */
export function assertSettingsComplete(settings: Settings, mode: Mode): void {
  const outdated = missingExplicitSettings(settings);
  if (outdated.length > 0)
    throw new SelfhostError(
      'SETTINGS_OUTDATED',
      `The settings file was written by an earlier version and lacks ${String(outdated.length)} setting${outdated.length === 1 ? '' : 's'}: ${outdated.join(', ')}.`,
      `Run pnpm selfhost:init: it adds only the missing lines (${mode === 'rehearsal' ? 'with the choices a rehearsal has always used' : 'empty, for you to fill in'}) and changes nothing else. Nothing was started.`,
      outdated,
    );
}

export interface Definition {
  readonly placeholder: Rendered;
  /** The same definition with what the settings file holds now (real image digests once they are pinned). */
  readonly render: (variables?: Record<string, string>) => Promise<Rendered>;
}

/** The definition before anything is built: the recorded answers, the live values, the safety rules and the four facts. */
export async function assertDefinition(
  ctx: StartContext,
  settings: Settings,
  state: InitState,
): Promise<Definition> {
  const mode = state.mode;
  const render = (variables: Record<string, string> = {}): Promise<Rendered> =>
    renderCompose({
      docker: ctx.docker,
      project: ctx.project,
      mode,
      settingsFile: ctx.paths.settings,
      variables,
      settingsKeys: settings.entries().map(([key]) => key),
    });
  // a rehearsal plays the recorded answers of src/cassettes: they must be exactly the reviewed ones (A1 H-1); a live deployment mounts none
  if (mode === 'rehearsal') assertCassettesIntact(CASSETTES_DIR, CASSETTES_LIST);
  assertErasuresFolder(settings.require(ERASURES_SETTING));
  const placeholder = await render(PLACEHOLDER_IMAGES);
  if (mode === 'live') {
    const missing = liveSettingsMissing(settings, coreEnvironment(placeholder));
    if (missing.length > 0)
      throw new SelfhostError(
        'LIVE_SETTINGS_MISSING',
        `A live deployment cannot start: ${String(missing.length)} value${missing.length === 1 ? ' is' : 's are'} missing or refused.`,
        `Put them in ${ctx.paths.settings} (and the secrets in their files), then run pnpm selfhost:up again. Nothing was started.`,
        missing,
      );
  }
  assertComposeRules(placeholder, mode);
  assertFactsAgree(placeholder, state);
  return { placeholder, render };
}

function portChecks(settings: Settings): PortCheck[] {
  const checks: PortCheck[] = [
    {
      port: Number(settings.require('EDGE_HTTPS_PORT')),
      purpose: 'the secure website port',
      flag: '--https-port',
    },
    {
      port: Number(settings.require('EDGE_HTTP_PORT')),
      purpose: 'the redirect to the secure website',
      flag: '--http-port',
    },
  ];
  if (settings.get('SELFHOST_MODE') === 'rehearsal')
    checks.push({
      port: Number(settings.require('MAILPIT_PORT')),
      purpose: 'the mail viewer (Mailpit)',
      flag: '--mailpit-port',
    });
  return checks;
}

/** Host ports the stack's own containers already publish (a second `up` must not call them taken). */
async function ownPorts(docker: Docker, project: string): Promise<Set<number>> {
  const result = await docker.run([
    'ps',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--format',
    '{{.Ports}}',
  ]);
  const ports = new Set<number>();
  for (const match of result.stdout.matchAll(/:(\d+)->/g)) ports.add(Number(match[1]));
  return ports;
}

/** The machine: memory, ports, networks. */
export async function assertMachine(
  ctx: StartContext,
  settings: Settings,
  definition: Definition,
  acceptLowMemory: boolean,
): Promise<void> {
  const available = await measureAvailableMiB(ctx.docker, nodeBaseImage());
  const held = available === undefined ? 0 : await measureHeldMiB(ctx.docker, ctx.project);
  assertMemory(available === undefined ? undefined : available + held, acceptLowMemory, ctx.say);
  await assertPortsFree(
    portChecks(settings),
    ctx.probePort,
    ctx.portOwner,
    await ownPorts(ctx.docker, ctx.project),
  );
  assertSubnetsFree(requestedSubnets(definition.placeholder), await foreignSubnets(ctx.docker, ctx.project));
}

/** The images, built or found, pinned by digest into the settings file. */
export async function pinImages(
  ctx: Pick<StartContext, 'docker' | 'project' | 'paths' | 'say'>,
  settings: Settings,
  build: boolean,
): Promise<void> {
  const images = await resolveImages(
    { docker: ctx.docker, project: ctx.project, say: ctx.say },
    settings,
    build,
  );
  for (const role of IMAGE_ROLES) settings.set(settingKey(role), images.pins[role]);
  writeSettings(ctx.paths.settings, settings);
  for (const line of images.changed) ctx.say(`Image changed: ${line}`);
}
