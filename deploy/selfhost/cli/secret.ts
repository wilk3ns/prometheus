import { assertDockerUsable } from './docker.js';
import { SelfhostError } from './errors.js';
import { runHelper } from './helper.js';
import { assertImagesCurrent } from './images.js';
import { upgradeNeeded } from './init-plan.js';
import { issueCertificates } from './init.js';
import { rotationInterrupted, type InitState, type PendingRotation } from './init-state.js';
import { LAYOUT, STATE_VOLUME, postgresImage } from './layout.js';
import { buildManifest, isIssuedFile, judgeManifest } from './manifest.js';
import {
  CERTIFICATES,
  assertAction,
  assertValue,
  carriersOf,
  servicesToRecreate,
  type Carrier,
} from './secret-plan.js';
import { PLACEHOLDER_PREFIX_PATTERN } from '@prometheus/secrets-file';
import { SETTINGS_MIGRATIONS, latestSettingsVersion } from './settings-migrations.js';
import { assertDefinition, assertMachine, assertSettingsComplete, pinImages } from './start-checks.js';
import { openStack, type OpenStack, type OpsContext } from './stack.js';
import { assertNotExpired, runUp, type UpContext } from './up.js';

export type SecretContext = OpsContext &
  Pick<UpContext, 'probePort' | 'portOwner'> & {
    /** Tests only: called after each durable step (a killed run is one that throws there). */
    readonly afterStep?: (step: 'staged' | 'carriers' | 'written' | 'recreated') => Promise<void> | void;
  };

export type SecretCommand = (
  | { readonly action: 'rotate'; readonly name: string }
  | { readonly action: 'set'; readonly name: string; readonly value: string }
  /** `build`: the images are built again first (an update of the program arrived while the change was unfinished). */
  | { readonly action: 'resume'; readonly build?: boolean }
) & { readonly acceptLowMemory?: boolean };

interface RestartOptions {
  readonly build: boolean;
  readonly acceptLowMemory: boolean;
}

/**
 * Every precondition of `up`, checked BEFORE anything is staged or removed: the services a change removes must be able to come back. With `build` the images are built here, while the application still
 * runs. Nothing is running: nothing is removed, so there is nothing to check.
 */
async function assertCanRestart(
  ctx: SecretContext,
  stack: OpenStack,
  name: string,
  options: RestartOptions,
): Promise<void> {
  if ((await stack.running()).length === 0) return;
  const { settings, state, volumes } = stack;
  // `up` would have to upgrade the deployment first, and no upgrade runs while a secret is half changed
  if (
    upgradeNeeded(state, {
      volumesFor: LAYOUT.volumesFor,
      settingsVersion: latestSettingsVersion(SETTINGS_MIGRATIONS),
    })
  )
    throw new SelfhostError(
      'SELFHOST_NOT_INITIALISED',
      'This version of the program adds something to the deployment, which has to happen before a secret changes.',
      'Run pnpm selfhost:up --build first. Nothing was changed.',
    );
  // a change of the certificates is the cure for expired ones
  if (name !== CERTIFICATES)
    assertNotExpired(
      await volumes.inspect(LAYOUT.manifest),
      (ctx.now ?? ((): Date => new Date()))().getTime(),
    );
  assertSettingsComplete(settings, state.mode);
  if (!options.build)
    await assertImagesCurrent({ docker: ctx.docker, project: ctx.project, say: ctx.say }, settings);
  const definition = await assertDefinition(ctx, settings, state);
  await assertMachine(ctx, settings, definition, options.acceptLowMemory);
  await pinImages(ctx, settings, options.build);
}

/** What the founder does when a change stops halfway: said every time, because the site may be down at that moment. */
function sayRecovery(say: (line: string) => void, name: string): void {
  say(`The change of ${name} is NOT finished. Nothing is lost: the new value is kept. To finish it:`);
  say('  1. fix what the message below names');
  say(
    '  2. pnpm selfhost:secret resume   (add --build if it says the images are older, --accept-low-memory if it says memory)',
  );
  say(
    '  If it still cannot start: pnpm selfhost:down, then pnpm selfhost:secret resume, then pnpm selfhost:up --build',
  );
}

const STAGED = `/vol/${STATE_VOLUME}/rotation/value`;

/**
 * 32 characters of base64url drawn inside the container, again while the reader of the secret files would take them for a development placeholder. `openssl` stands alone on its line so that `set -e`
 * sees it fail, and the value only ever passes through the shell's built-in `printf`.
 */
export const DRAW_SECRET = `{ while :; do r=$(openssl rand -base64 24); v=$(printf '%s' "$r" | tr '+/' '-_' | tr -d '=\\n'); test -n "$v"; printf '%s' "$v" | grep -qiE '${PLACEHOLDER_PREFIX_PATTERN}' || break; done; printf '%s' "$v"; }`;

async function helper(
  ctx: OpsContext,
  script: string,
  volumes: readonly string[],
  input?: string,
): Promise<void> {
  const result = await runHelper(ctx.docker, {
    project: ctx.project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', script],
    mounts: volumes.map((volume) => ({ volume, readOnly: false })),
    ...(input === undefined ? {} : { input }),
    writes: true,
  });
  if (result.code !== 0) throw new Error(`writing the secret failed: ${result.stderr.trim()}`);
}

/**
 * The new value is kept in `init_state` (root only) until every volume holds it: a killed run finishes with the SAME value. It is drawn or received inside the container. A drawn value is 24 bytes, 32
 * characters: MinIO refuses a secret key longer than 40.
 */
async function stage(ctx: OpsContext, value: string | undefined): Promise<void> {
  const draw = value === undefined ? DRAW_SECRET : 'cat';
  await helper(
    ctx,
    `set -eu; umask 077; mkdir -p /vol/${STATE_VOLUME}/rotation; ${draw} > ${STAGED}.tmp; test -s ${STAGED}.tmp; chmod 0400 ${STAGED}.tmp; mv -f ${STAGED}.tmp ${STAGED}`,
    [STATE_VOLUME],
    value,
  );
}

/** Every carrier, each replaced by a rename in its own volume with the owner and mode it must have. */
async function writeCarriers(ctx: OpsContext, carriers: readonly Carrier[]): Promise<void> {
  const lines = carriers.map((carrier) => {
    const owner = LAYOUT.owners[carrier.volume];
    if (owner === undefined) throw new Error(`no owner for ${carrier.volume}`);
    const source =
      carrier.format === 'raw' ? `cat ${STAGED}` : `printf 'requirepass %s\\n' "$(cat ${STAGED})"`;
    const target = `/vol/${carrier.volume}/${carrier.file}`;
    const temporary = `/vol/${carrier.volume}/.tmp-rotation`;
    return `rm -f ${temporary}; (umask 077; ${source} > ${temporary}); chown ${String(owner.uid)}:${String(owner.gid)} ${temporary}; chmod 0400 ${temporary}; mv -f ${temporary} ${target}`;
  });
  await helper(ctx, ['set -eu', ...lines].join('\n'), [
    STATE_VOLUME,
    ...new Set(carriers.map((c) => c.volume)),
  ]);
}

/** Only what this change wrote may differ from the record: a file changed by someone else is not adopted as good. */
export function assertOnlyChanged(
  recorded: InitState['files'],
  seen: Parameters<typeof judgeManifest>[1],
  mayChange: (path: string) => boolean,
): void {
  const findings = judgeManifest(recorded, seen);
  const foreign = [...findings.contentChanged, ...findings.missing, ...findings.unexpected].filter(
    (path) => !mayChange(path),
  );
  if (foreign.length > 0 || findings.permissionsWrong.length > 0)
    throw new SelfhostError(
      'FILES_TAMPERED',
      'Files that this change does not write differ from the record.',
      'Do not continue. Restore from a backup.',
      [...foreign, ...findings.permissionsWrong],
    );
}

async function record(stack: OpenStack, name: string, carriers: readonly Carrier[]): Promise<InitState> {
  const seen = await stack.volumes.inspect(LAYOUT.manifest);
  const paths = new Set(carriers.map((c) => `${c.volume}/${c.file}`));
  assertOnlyChanged(stack.state.files, seen, (path) =>
    name === CERTIFICATES ? isIssuedFile(path) : paths.has(path),
  );
  const rotation: PendingRotation = {
    name,
    phase: 'written',
    startedAt: stack.state.rotation?.startedAt ?? new Date().toISOString(),
  };
  // the manifest and the phase, in ONE atomic replacement of the record
  const next: InitState = { ...stack.state, files: buildManifest(seen), rotation };
  await stack.volumes.writeState(next);
  return next;
}

/** The running cluster's administrator password: set from the file the server's container already holds, so the value never leaves the containers. */
const ALTER_ADMIN = `psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 <<'SQL'
\\set pw \`cat /run/prometheus/secrets/pg_admin_password\`
ALTER ROLE postgres PASSWORD :'pw';
SQL
`;

/** The cluster keeps its own copy of the administrator's password, so the change is made IN the cluster, whether or not the application is running, before anything is recorded as done. */
async function alterAdministrator(stack: OpenStack, running: readonly string[]): Promise<void> {
  if (!running.includes('postgres')) await stack.compose(['up', '-d', '--wait', '--no-deps', 'postgres']);
  await stack.compose(['exec', '-T', 'postgres', 'sh', '-s'], ALTER_ADMIN);
  if (running.length === 0) await stack.compose(['rm', '-s', '-f', 'postgres']);
}

async function finish(
  ctx: SecretContext,
  stack: OpenStack,
  name: string,
  carriers: readonly Carrier[],
  options: RestartOptions,
): Promise<void> {
  const services = servicesToRecreate(name, carriers).filter(
    (service) => stack.state.mode === 'live' || service !== 'mailpit',
  );
  const running = await stack.running();
  if (name === 'pg_admin_password') await alterAdministrator(stack, running);
  if (running.length > 0) {
    ctx.say(`Recreating the services that read it: ${services.join(', ')}...`);
    await stack.compose(['rm', '-s', '-f', ...services]);
    // `assertCanRestart` has built whatever `--build` asked for, before anything was removed
    await runUp(
      { ...ctx, finishingRotation: true },
      { build: false, acceptLowMemory: options.acceptLowMemory, waitTimeoutSeconds: 600 },
    );
    await ctx.afterStep?.('recreated');
  }
  const state = await stack.volumes.readState();
  if (state === undefined) throw new Error('the deployment record is gone');
  const { rotation: _done, ...rest } = state;
  await stack.volumes.writeState(rest);
  await helper(ctx, `rm -rf /vol/${STATE_VOLUME}/rotation`, [STATE_VOLUME]);
  ctx.say(
    running.length > 0
      ? `${name} is changed and the services are running with it.`
      : `${name} is stored; it is used at the next pnpm selfhost:up.`,
  );
}

/** Writes the staged value everywhere and records it. */
async function apply(
  ctx: SecretContext,
  stack: OpenStack,
  name: string,
  carriers: readonly Carrier[],
): Promise<OpenStack> {
  if (name === CERTIFICATES)
    await issueCertificates(ctx, LAYOUT, stack.state.domain, stack.state.mode, {
      leafDays: 397,
      force: true,
    });
  else await writeCarriers(ctx, carriers);
  await ctx.afterStep?.('carriers');
  const state = await record(stack, name, carriers);
  await ctx.afterStep?.('written');
  return { ...stack, state };
}

export async function runSecret(ctx: SecretContext, command: SecretCommand): Promise<void> {
  await assertDockerUsable(ctx.docker);
  let stack = await openStack(ctx);
  const { mode, rotation } = stack.state;
  const options: RestartOptions = {
    build: command.action === 'resume' && command.build === true,
    acceptLowMemory: command.acceptLowMemory === true,
  };

  if (command.action === 'resume') {
    if (rotation === undefined) {
      ctx.say('No secret change is unfinished.');
      return;
    }
    const carriers = rotation.name === CERTIFICATES ? [] : carriersOf(rotation.name, mode);
    try {
      await assertCanRestart(ctx, stack, rotation.name, options);
      if (rotation.phase === 'staged') stack = await apply(ctx, stack, rotation.name, carriers);
      await finish(ctx, stack, rotation.name, carriers, options);
    } catch (error) {
      sayRecovery(ctx.say, rotation.name);
      throw error;
    }
    return;
  }

  if (rotation !== undefined) throw rotationInterrupted(rotation.name);
  const { action, name } = command;
  assertAction(action, name);
  const carriers = name === CERTIFICATES ? [] : carriersOf(name, mode);
  if (command.action === 'set') assertValue(name, command.value);
  if (action === 'rotate' && !(await stack.running()).includes('postgres'))
    throw new SelfhostError(
      'SELFHOST_NOT_RUNNING',
      'A rotation needs the running application.',
      'Run pnpm selfhost:up first. Nothing was changed.',
    );
  // nothing is written over a deployment that differs from its own record
  assertOnlyChanged(stack.state.files, await stack.volumes.inspect(LAYOUT.manifest), () => false);
  await assertCanRestart(ctx, stack, name, options);

  if (name !== CERTIFICATES) await stage(ctx, command.action === 'set' ? command.value : undefined);
  const started: InitState = {
    ...stack.state,
    rotation: { name, phase: 'staged', startedAt: (ctx.now ?? ((): Date => new Date()))().toISOString() },
  };
  await stack.volumes.writeState(started);
  try {
    await ctx.afterStep?.('staged');
    stack = await apply(ctx, { ...stack, state: started }, name, carriers);
    await finish(ctx, stack, name, carriers, options);
  } catch (error) {
    sayRecovery(ctx.say, name);
    throw error;
  }
}
