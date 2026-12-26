import { randomBytes } from 'node:crypto';
import { PLACEHOLDER_IMAGES, assertComposeRules, coreEnvironment, renderCompose } from './compose.js';
import { assertDockerUsable, type Docker } from './docker.js';
import { bundleSecretGenerator } from './bundle.js';
import { SelfhostError } from './errors.js';
import { edgeServedNames } from './edge-names.js';
import { erasuresFolder, prepareErasuresFolder } from './erasures-folder.js';
import { containerScript, runHelper } from './helper.js';
import { planInit, validatePort, type InitFlags, type InitPlan } from './init-plan.js';
import { INIT_STATE_FORMAT, restoreInterrupted, rotationInterrupted, type InitState } from './init-state.js';
import {
  CADDY_VOLUME,
  LAYOUT,
  PKI_VOLUME,
  STATE_VOLUME,
  nodeBaseImage,
  postgresImage,
  type Mode,
  type Paths,
  type VolumeLayout,
} from './layout.js';
import { buildManifest, type Inspected } from './manifest.js';
import { CADDY_OWNER } from './owners.js';
import { lastLines } from './redact.js';
import {
  DEFAULT_HTTPS_PORT,
  DEFAULT_HTTP_PORT,
  DEFAULT_MAILPIT_PORT,
  initSettings,
  readSettings,
  writeSettings,
  type InitRequest,
  type Settings,
} from './settings.js';
import { StackVolumes } from './volumes.js';
import { liveSettingsMissing } from './live-settings.js';
import {
  SETTINGS_MIGRATIONS,
  applySettingsMigrations,
  latestSettingsVersion,
  type SettingsMigration,
} from './settings-migrations.js';

/** The points a run can stop at, in order (tests crash after each: the next run resumes). `upgrade-intent` exists only when the deployment already existed and gains something. */
export type InitStep =
  | 'state-volume'
  | 'intent'
  | 'upgrade-intent'
  | 'settings'
  | 'volumes'
  | 'erasures-folder'
  | 'secrets'
  | 'pki'
  | 'caddy'
  | 'complete';

export interface InitContext {
  readonly docker: Docker;
  readonly project: string;
  readonly paths: Paths;
  readonly say: (line: string) => void;
  readonly now?: () => Date;
  /** Tests only: called after each step; a throw there is a crash at that point. */
  readonly afterStep?: (step: InitStep) => void | Promise<void>;
  /** Tests only: the validity of the leaf certificates in days (default 397; 0 issues an already expired one). */
  readonly leafDays?: number;
  /** Tests only: another table (as a layout) than the real one, to prove what an addition does. */
  readonly layout?: VolumeLayout;
  /** Tests only: other settings migrations than the real list. */
  readonly migrations?: readonly SettingsMigration[];
  /** True when `up` runs this routine: it does not say "Next: pnpm selfhost:up". */
  readonly calledByUp?: boolean;
}

export interface InitOutcome {
  readonly changed: boolean;
  readonly state: InitState;
}

interface Action {
  readonly volume: string;
  readonly name: string;
  readonly action: 'created' | 'kept' | 'repaired' | 'renewed';
}

const count = (actions: readonly Action[], action: Action['action']): number =>
  actions.filter((a) => a.action === action).length;

const ownersText = (layout: VolumeLayout): string =>
  Object.entries(layout.owners)
    .map(([volume, owner]) => `${volume} ${String(owner.uid)} ${String(owner.gid)}`)
    .join('\n');

function parseActions(stdout: string, prefix: 'secret' | 'leaf'): Action[] {
  const out: Action[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (prefix === 'secret' && line.startsWith('{')) {
      const parsed = JSON.parse(line) as Action;
      out.push({ volume: parsed.volume, name: parsed.name, action: parsed.action });
    } else if (prefix === 'leaf' && line.startsWith('leaf ')) {
      const [, path = '', action = ''] = line.split(' ');
      const slash = path.indexOf('/');
      out.push({
        volume: path.slice(0, slash),
        name: path.slice(slash + 1),
        action: action as Action['action'],
      });
    }
  }
  return out;
}

export async function runInit(
  ctx: InitContext,
  flags: InitFlags,
  nodeImage: string = nodeBaseImage(),
): Promise<InitOutcome> {
  await assertDockerUsable(ctx.docker);
  const helperImage = postgresImage();
  const layout = ctx.layout ?? LAYOUT;
  const migrations = ctx.migrations ?? SETTINGS_MIGRATIONS;
  const volumes = new StackVolumes(ctx.docker, ctx.project, helperImage);
  const after = async (step: InitStep): Promise<void> => {
    await ctx.afterStep?.(step);
  };
  const now = ctx.now ?? ((): Date => new Date());

  // ---- 1. look (nothing is written: every recorded file is verified here, before anything changes)
  const httpsPort = validatePort('--https-port', flags.httpsPort, DEFAULT_HTTPS_PORT);
  const httpPort = validatePort('--http-port', flags.httpPort, DEFAULT_HTTP_PORT);
  const existing = await volumes.existing();
  const state = await volumes.readState();
  // before the files are judged: a half-restored deployment is neither repaired nor renewed
  if (state?.restore !== undefined) throw restoreInterrupted(ctx.project);
  const inspected: Inspected =
    state === undefined && existing.size <= (existing.has(STATE_VOLUME) ? 1 : 0)
      ? { files: new Map(), directories: new Map(), certificates: new Map() }
      : await volumes.inspect(layout.manifest);
  const plan: InitPlan = planInit(
    {
      volumes: existing,
      unlabelled: await volumes.unlabelled(layout.every),
      state,
      inspected,
    },
    flags,
    { volumesFor: layout.volumesFor, settingsVersion: latestSettingsVersion(migrations) },
  );
  const erasuresDir = erasuresFolder(flags.erasuresDir ?? state?.erasuresExportDir ?? ctx.paths.erasures);
  const facts = plan.kind === 'fresh' ? plan.facts : plan.state;
  const mode: Mode = facts.mode;
  let changed = false;

  if (state?.rotation !== undefined) throw rotationInterrupted(state.rotation.name);

  // ---- 2. the intent record, before anything else
  let current: InitState;
  if (plan.kind === 'fresh') {
    ctx.say(
      `Setting up ${ctx.project}: ${mode === 'rehearsal' ? 'a rehearsal on this computer only' : 'a live deployment'} for ${facts.domain}.`,
    );
    if (!existing.has(STATE_VOLUME)) await volumes.create(STATE_VOLUME);
    await after('state-volume');
    current = {
      format: INIT_STATE_FORMAT,
      generation: randomBytes(8).toString('hex'),
      status: 'in_progress',
      project: ctx.project,
      mode,
      edgeMode: plan.facts.edgeMode,
      domain: plan.facts.domain,
      createdAt: now().toISOString(),
      completedAt: null,
      volumes: [],
      // a new deployment starts with the defaults of this version: every migration is already behind it
      settingsVersion: latestSettingsVersion(migrations),
      files: {},
    };
    await volumes.writeState(current);
    changed = true;
    await after('intent');
  } else {
    current = plan.state;
    if (plan.kind === 'resume')
      ctx.say('An earlier setup was interrupted; continuing it (nothing already made is replaced).');
    else if (plan.upgrade) {
      if (plan.state.status === 'upgrading')
        ctx.say('An earlier upgrade was interrupted; continuing it (nothing already made is replaced).');
      else
        ctx.say(
          `Upgrading ${ctx.project}: ${
            plan.additions.length > 0
              ? `adding ${String(plan.additions.length)} volume${plan.additions.length === 1 ? '' : 's'} (${plan.additions.join(', ')})`
              : 'bringing its settings up to date'
          }. Every existing secret, certificate and setting is kept.`,
        );
      // the recorded files stay the OLD manifest while the upgrade runs: a resume verifies them all again
      current = { ...plan.state, format: INIT_STATE_FORMAT, status: 'upgrading' };
      if (plan.state.status !== 'upgrading') {
        await volumes.writeState(current);
        changed = true;
      }
      await after('upgrade-intent');
    }
  }

  // ---- 3. the settings file (non-secret), then the migrations not yet applied to it
  const previous = readSettings(ctx.paths.settings);
  const request: InitRequest = {
    mode,
    edgeMode: current.edgeMode,
    domain: current.domain,
    httpsPort:
      flags.httpsPort === undefined ? Number(previous?.get('EDGE_HTTPS_PORT') ?? httpsPort) : httpsPort,
    httpPort: flags.httpPort === undefined ? Number(previous?.get('EDGE_HTTP_PORT') ?? httpPort) : httpPort,
    mailpitPort:
      flags.mailpitPort === undefined
        ? Number(previous?.get('MAILPIT_PORT') ?? DEFAULT_MAILPIT_PORT)
        : validatePort('--mailpit-port', flags.mailpitPort, DEFAULT_MAILPIT_PORT),
    erasuresDir,
  };
  const settings = initSettings(previous, request);
  const migrated = applySettingsMigrations(settings, current.settingsVersion, migrations, mode);
  if (previous === undefined || !previous.equals(settings)) {
    writeSettings(ctx.paths.settings, settings);
    changed = true;
    ctx.say(`Settings ${previous === undefined ? 'written' : 'updated'}: ${ctx.paths.settings}`);
  }
  for (const note of migrated.notes) ctx.say(note);
  await after('settings');

  // ---- 4. the stack's own configuration decides which secrets exist
  const coreEnv = await coreEnvironmentFor(ctx, mode, settings);
  if (mode === 'live') {
    const missing = liveSettingsMissing(settings, coreEnv);
    if (missing.length > 0)
      throw new SelfhostError(
        'LIVE_SETTINGS_MISSING',
        `A live deployment needs ${String(missing.length)} more value${missing.length === 1 ? '' : 's'} in the settings file before its secrets can be made.`,
        `Add them to ${ctx.paths.settings}, then run pnpm selfhost:init again (it continues where it stopped).`,
        missing,
      );
  }

  // ---- 5. volumes: the ones the table declares and do not exist yet
  const wanted = layout.volumesFor(mode);
  const missingVolumes = wanted.filter((volume) => !existing.has(volume) && volume !== STATE_VOLUME);
  for (const volume of missingVolumes) await volumes.create(volume);
  if (missingVolumes.length > 0) {
    changed = true;
    ctx.say(`Volumes created: ${String(missingVolumes.length)}.`);
  }
  await after('volumes');
  if (current.erasuresExportDir !== erasuresDir) {
    await prepareErasuresFolder(ctx, erasuresDir);
    ctx.say(
      current.erasuresExportDir === undefined
        ? `The record of erasures is exported daily to ${erasuresDir}. Keep that folder: a restore needs it.`
        : `The record of erasures is exported to ${erasuresDir} from the next start on. Move the files of ${current.erasuresExportDir} there: a restore needs them.`,
    );
  }
  await after('erasures-folder');

  // ---- 6. secrets and certificates, each in its own container with no network (a file that exists is kept, never overwritten)
  const secretVolumes = wanted.filter((volume) => volume in layout.owners);
  const generator = await bundleSecretGenerator();
  const secretRun = await runHelper(ctx.docker, {
    project: ctx.project,
    image: nodeImage,
    entrypoint: 'node',
    args: ['-'],
    mounts: secretVolumes.map((volume) => ({ volume, readOnly: false })),
    env: {
      OWNERS_JSON: JSON.stringify(layout.owners),
      VOLUMES_JSON: JSON.stringify(secretVolumes),
      CORE_ENV_JSON: JSON.stringify(coreEnv),
    },
    input: generator,
    writes: true,
  });
  if (secretRun.code !== 0)
    throw new Error(
      `the secret generator failed (exit ${String(secretRun.code)}): ${lastLines(secretRun.stderr, 6).join(' / ')}`,
    );
  const secretActions = parseActions(secretRun.stdout, 'secret');
  await after('secrets');

  const pki = await issueCertificates(ctx, layout, current.domain, mode, {
    leafDays: ctx.leafDays ?? 397,
    force: false,
  });
  const leafActions = parseActions(pki, 'leaf');
  const authorities = pki.split(/\r?\n/).filter((line) => line.startsWith('ca ')).length;
  await after('pki');

  // ---- 7. caddy's own volume belongs to the edge's user
  await ensureCaddyVolume(ctx, helperImage);
  await after('caddy');

  // ---- 8. record what now exists: the manifest, the volume set and the settings version, in one write that replaces the intent
  const seen = await volumes.inspect(layout.manifest);
  const manifest = buildManifest(seen);
  const sameRecord =
    current.status === 'complete' &&
    JSON.stringify(manifest) === JSON.stringify(current.files) &&
    current.settingsVersion === migrated.version &&
    current.erasuresExportDir === erasuresDir &&
    plan.kind === 'verify' &&
    !plan.upgrade;
  if (!sameRecord) {
    current = {
      ...current,
      format: INIT_STATE_FORMAT,
      status: 'complete',
      completedAt: current.completedAt ?? now().toISOString(),
      volumes: [...wanted],
      settingsVersion: migrated.version,
      files: manifest,
      erasuresExportDir: erasuresDir,
    };
    await volumes.writeState(current);
    changed = true;
  }
  await after('complete');

  const created = count(secretActions, 'created');
  const repaired = count(secretActions, 'repaired') + count(leafActions, 'repaired');
  const renewed = count(leafActions, 'renewed');
  const issued = count(leafActions, 'created');
  if (created + repaired + renewed + issued + authorities > 0) changed = true;

  if (!changed) {
    ctx.say(
      `Nothing changed: ${ctx.project} is already set up (${mode}, ${current.domain}); ${String(secretActions.length)} secret files and ${String(leafActions.length)} certificates were checked.`,
    );
  } else {
    if (created > 0)
      ctx.say(`Secrets made: ${String(created)} (each in its own volume, readable only by its service).`);
    if (authorities > 0)
      ctx.say(
        `Certificate authorities made: ${String(authorities)} (their private keys stay in the init_state volume).`,
      );
    if (issued > 0) ctx.say(`Certificates issued: ${String(issued)}.`);
    if (renewed > 0)
      ctx.say(
        `Certificates renewed: ${String(renewed)}. A running stack must be restarted (pnpm selfhost:down, then pnpm selfhost:up) to use them.`,
      );
    if (repaired > 0) ctx.say(`File owners or modes put right: ${String(repaired)}.`);
    if (ctx.calledByUp !== true) ctx.say(`Done. Next: pnpm selfhost:up`);
  }
  return { changed, state: current };
}

/** The two authorities and every leaf (`container/issue-pki.sh`): a valid leaf is kept unless `force` (a rotation of the certificates). Returns the script's report. */
export async function issueCertificates(
  ctx: Pick<InitContext, 'docker' | 'project'>,
  layout: VolumeLayout,
  domain: string,
  mode: Mode,
  options: { readonly leafDays: number; readonly force: boolean },
): Promise<string> {
  const secretVolumes = layout.volumesFor(mode).filter((volume) => volume in layout.owners);
  const run = await runHelper(ctx.docker, {
    project: ctx.project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-s'],
    mounts: [STATE_VOLUME, PKI_VOLUME, ...secretVolumes].map((volume) => ({ volume, readOnly: false })),
    env: {
      DOMAIN: domain,
      EDGE_NAMES: edgeServedNames(domain).join(','),
      REHEARSAL: mode === 'rehearsal' ? '1' : '0',
      OWNERS: ownersText(layout),
      LEAF_DAYS: String(options.leafDays),
      FORCE_LEAVES: options.force ? '1' : '0',
    },
    input: containerScript('issue-pki.sh'),
    writes: true,
  });
  if (run.code !== 0)
    throw new Error(
      `the certificate step failed (exit ${String(run.code)}): ${lastLines(run.stderr, 6).join(' / ')}`,
    );
  return run.stdout;
}

/** Caddy writes its own state into `caddy_data`: the edge's user owns it, nobody else may enter (compose-time mode 0700). */
async function ensureCaddyVolume(ctx: InitContext, helperImage: string): Promise<void> {
  const result = await runHelper(ctx.docker, {
    project: ctx.project,
    image: helperImage,
    entrypoint: 'sh',
    args: [
      '-c',
      `chown ${String(CADDY_OWNER.uid)}:${String(CADDY_OWNER.gid)} /vol/${CADDY_VOLUME} && chmod 0700 /vol/${CADDY_VOLUME}`,
    ],
    mounts: [{ volume: CADDY_VOLUME, readOnly: false }],
    writes: true,
  });
  if (result.code !== 0) throw new Error(`preparing ${CADDY_VOLUME} failed: ${result.stderr.trim()}`);
}

/** The core's environment as Compose resolves it for these settings (the input of the secret set; no secret is in it). */
export async function coreEnvironmentFor(
  ctx: InitContext,
  mode: Mode,
  settings: Settings,
): Promise<Record<string, string>> {
  const rendered = await renderCompose({
    docker: ctx.docker,
    project: ctx.project,
    mode,
    variables: { ...PLACEHOLDER_IMAGES, ...settings.toRecord(), ...liveFillers(mode, settings) },
    settingsKeys: settings.entries().map(([key]) => key),
  });
  if (mode === 'rehearsal') assertComposeRules(rendered, mode);
  return coreEnvironment(rendered);
}

/** A live settings file may still lack a value Compose requires (`:?`); the render gets a stand-in so the COMPLETE list of what is missing can be produced from the core's own loader. */
function liveFillers(mode: Mode, settings: Settings): Record<string, string> {
  return mode === 'live' && !settings.has('BREAKER_UAH_PER_EUR') ? { BREAKER_UAH_PER_EUR: '1' } : {};
}
