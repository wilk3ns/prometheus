import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { BACKUP_MARKER } from './backup/marker.js';
import { assertComposeRules, assertFactsAgree, composeRunOptions } from './compose.js';
import { runInit, type InitContext } from './init.js';
import { assertRecordedVolumesPresent, upgradeNeeded } from './init-plan.js';
import { SETTINGS_MIGRATIONS, latestSettingsVersion } from './settings-migrations.js';
import { assertDockerUsable, type Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import { oneShotServices } from '../service-table.mjs';
import { assertImagesCurrent } from './images.js';
import { restoreInterrupted, rotationInterrupted, type InitState } from './init-state.js';
import { LAYOUT, composeHead, postgresImage, type Paths } from './layout.js';
import { EXPIRY_WARNING_DAYS, judgeManifest, reportExpiry, type Inspected } from './manifest.js';
import type { PortOwner, PortProbe } from './ports.js';
import { lastLines } from './redact.js';
import { ERASURES_SETTING, readSettings, type Settings } from './settings.js';
import { assertDefinition, assertMachine, assertSettingsComplete, pinImages } from './start-checks.js';
import { StackVolumes } from './volumes.js';

export interface UpOptions {
  readonly build: boolean;
  readonly acceptLowMemory: boolean;
  readonly waitTimeoutSeconds: number;
}

export interface UpContext {
  readonly docker: Docker;
  readonly project: string;
  readonly paths: Paths;
  readonly say: (line: string) => void;
  readonly probePort: PortProbe;
  readonly portOwner: PortOwner;
  readonly now?: () => Date;
  /** Only `selfhost:secret` sets it: it starts the services while its own change is still recorded as under way. */
  readonly finishingRotation?: boolean;
  /** Tests only: the seams of the additive routine `up` runs (a crash after a step, another table, other settings migrations). */
  readonly additive?: Pick<InitContext, 'afterStep' | 'layout' | 'migrations' | 'leafDays'>;
}

export interface Loaded {
  readonly settings: Settings;
  readonly state: InitState;
  readonly volumes: StackVolumes;
}

const notInitialised = (): SelfhostError =>
  new SelfhostError(
    'SELFHOST_NOT_INITIALISED',
    'This deployment has not been set up yet.',
    'Run pnpm selfhost:init first.',
  );

/**
 * The two records `init` leaves: the settings file and the init state. A missing or unfinished one is `SELFHOST_NOT_INITIALISED`. An interrupted UPGRADE of a deployment that existed
 * (`upgrading`) is let through when the caller says it will finish it (`up` does; `status` only reports).
 */
export async function loadDeployment(
  ctx: Pick<UpContext, 'docker' | 'project' | 'paths'>,
  options: { readonly finishUpgrade?: boolean; readonly reportRestore?: boolean } = {},
): Promise<Loaded> {
  const volumes = new StackVolumes(ctx.docker, ctx.project, postgresImage());
  const settings = readSettings(ctx.paths.settings);
  const state = await volumes.readState();
  if (settings === undefined || state === undefined) throw notInitialised();
  // only `status` asks to see such a deployment; everything else refuses it
  if (state.restore !== undefined && options.reportRestore !== true) throw restoreInterrupted(ctx.project);
  if (state.status === 'upgrading' && options.finishUpgrade !== true)
    throw new SelfhostError(
      'SELFHOST_NOT_INITIALISED',
      'An upgrade of this deployment was interrupted and is not finished.',
      'Run pnpm selfhost:up; it continues the upgrade where it stopped and starts the deployment.',
    );
  if (state.status === 'in_progress')
    throw new SelfhostError(
      'SELFHOST_NOT_INITIALISED',
      'The setup of this deployment was interrupted and is not finished.',
      'Run pnpm selfhost:init again; it continues where it stopped.',
    );
  const settingsMode = settings.get('SELFHOST_MODE');
  const differences: string[] = [];
  if (settingsMode !== state.mode)
    differences.push(`mode: init recorded ${state.mode}, the settings file says ${String(settingsMode)}`);
  if (settings.get('PUBLIC_BASE_DOMAIN') !== state.domain)
    differences.push(
      `domain: init recorded ${state.domain}, the settings file says ${String(settings.get('PUBLIC_BASE_DOMAIN'))}`,
    );
  if (settings.get('EDGE_MODE') !== state.edgeMode)
    differences.push(
      `edge mode: init recorded ${state.edgeMode}, the settings file says ${String(settings.get('EDGE_MODE'))}`,
    );
  if (
    state.status === 'complete' &&
    state.erasuresExportDir !== undefined &&
    settings.get(ERASURES_SETTING) !== state.erasuresExportDir
  )
    differences.push(
      `folder of the erasure exports: init recorded ${state.erasuresExportDir}, the settings file says ${String(settings.get(ERASURES_SETTING))} (to change it: pnpm selfhost:init --erasures-dir <folder>)`,
    );
  if (differences.length > 0)
    throw new SelfhostError(
      'DEPLOYMENT_FACTS_MISMATCH',
      'The settings file does not describe the deployment that init created, and one deployment keeps its mode for life.',
      'Put the settings file back as init wrote it (run pnpm selfhost:init to rewrite it), or remove the whole deployment with pnpm selfhost:down --purge-data --confirm prometheus-selfhost and start a new one.',
      differences,
    );
  return { settings, state, volumes };
}

/** Refuses a deployment with an expired certificate (its services could not start); answers what expires when. */
export function assertNotExpired(seen: Inspected, nowMs: number): ReturnType<typeof reportExpiry> {
  const expiry = reportExpiry(seen, nowMs);
  if (expiry.expired.length > 0)
    throw new SelfhostError(
      'CERT_EXPIRED',
      'A certificate of this deployment has expired, so its services could not start.',
      'Run pnpm selfhost:init to issue new ones, then run this command again.',
      expiry.expired.map((p) => `expired: ${p}`),
    );
  return expiry;
}

/** Secret files that are missing, changed, or have the wrong owner or mode; certificates that are expired. Warnings for certificates under 30 days. */
export function assertFilesIntact(
  state: InitState,
  seen: Inspected,
  nowMs: number,
  say: (line: string) => void,
): void {
  const findings = judgeManifest(state.files, seen);
  if (findings.missing.length > 0 || findings.contentChanged.length > 0)
    throw new SelfhostError(
      'FILES_TAMPERED',
      'Secret files are missing or differ from what init recorded, so nothing was started.',
      'Do not edit the volumes by hand. Restore them from a backup, or remove the whole deployment with pnpm selfhost:down --purge-data --confirm prometheus-selfhost and run pnpm selfhost:init.',
      [
        ...findings.missing.map((p) => `missing: ${p}`),
        ...findings.contentChanged.map((p) => `changed: ${p}`),
      ],
    );
  if (findings.permissionsWrong.length > 0)
    throw new SelfhostError(
      'FILES_TAMPERED',
      'Some secret files have a different owner or mode than init gave them, so nothing was started.',
      'Run pnpm selfhost:init: it puts owners and modes right without touching the contents.',
      findings.permissionsWrong.map((p) => `wrong owner or mode: ${p}`),
    );
  const expiry = assertNotExpired(seen, nowMs);
  for (const entry of expiry.expiring)
    say(
      `Warning: ${entry.path} expires in ${String(entry.days)} days (limit ${String(EXPIRY_WARNING_DAYS)}). pnpm selfhost:init renews it.`,
    );
}

export interface ComposeRow {
  Service?: string;
  State?: string;
  Health?: string;
  ExitCode?: number;
}

/** `docker compose ps --all --format json` is one JSON object per line (or one array, in older versions). */
export function parsePs(stdout: string): ComposeRow[] {
  const text = stdout.trim();
  if (text === '') return [];
  if (text.startsWith('[')) return JSON.parse(text) as ComposeRow[];
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as ComposeRow);
}

export interface HealthVerdict {
  readonly problems: readonly string[];
}

/** Every service must be running and healthy; a one-shot service of the table (`migrate`) must have exited with 0. */
export function judgeHealth(
  rows: readonly ComposeRow[],
  expectedServices: readonly string[],
  oneShot: readonly string[] = oneShotServices(),
): HealthVerdict {
  const problems: string[] = [];
  for (const service of expectedServices) {
    const row = rows.find((r) => r.Service === service);
    if (row === undefined) {
      problems.push(`${service}: not started`);
      continue;
    }
    if (oneShot.includes(service)) {
      if (row.State !== 'exited' || row.ExitCode !== 0)
        problems.push(
          `${service}: ${row.State ?? 'unknown'}, exit code ${String(row.ExitCode)} (it must finish with 0)`,
        );
    } else if (
      row.State !== 'running' ||
      (row.Health !== undefined && row.Health !== '' && row.Health !== 'healthy')
    )
      problems.push(
        `${service}: ${row.State ?? 'unknown'}${row.Health === undefined || row.Health === '' ? '' : `, ${row.Health}`}`,
      );
  }
  return { problems };
}

export const originsFor = (
  settings: Settings,
): { site: string; app: string; ops: string; mail: string | undefined } => {
  const domain = settings.require('PUBLIC_BASE_DOMAIN');
  const suffix = settings.get('PUBLIC_PORT_SUFFIX') ?? '';
  const mailpit = settings.get('MAILPIT_PORT');
  return {
    site: `https://${domain}${suffix}/`,
    app: `https://app.${domain}${suffix}/`,
    ops: `https://ops.${domain}${suffix}/`,
    mail:
      settings.get('SELFHOST_MODE') === 'rehearsal' && mailpit !== undefined
        ? `https://127.0.0.1:${mailpit}/`
        : undefined,
  };
};

export async function runUp(ctx: UpContext, options: UpOptions): Promise<void> {
  const now = ctx.now ?? ((): Date => new Date());
  await assertDockerUsable(ctx.docker);
  const first = await loadDeployment(ctx, { finishUpgrade: true });
  const volumes = first.volumes;
  let { settings, state } = first;
  if (state.rotation !== undefined && ctx.finishingRotation !== true)
    throw rotationInterrupted(state.rotation.name);
  const mode = state.mode;

  // ---- 1. what is on disk: files, owners, modes, certificates (every recorded file, before anything changes)
  const layout = ctx.additive?.layout ?? LAYOUT;
  assertRecordedVolumesPresent(state, await volumes.existing());
  // only the volumes the record knows: a volume an interrupted upgrade has just created is empty and still belongs to root, and the routine below puts it right
  const recorded = layout.manifest.filter((volume) => state.volumes.includes(volume));
  assertFilesIntact(state, await volumes.inspect(recorded), now().getTime(), ctx.say);

  // ---- 2. the definition, before anything is built: the settings written by an earlier version, the live values, the safety rules, the four facts
  assertSettingsComplete(settings, mode);
  // R1 S-4: images built from older sources than the ones on this computer are refused here, with the command to run, before anything is rendered or started
  if (!options.build)
    await assertImagesCurrent({ docker: ctx.docker, project: ctx.project, say: ctx.say }, settings);

  // ---- 2b. the same additive routine as `init`, only when the deployment gains something (a volume, a setting): it writes its intent first and a crash anywhere resumes. Everything above only read.
  if (
    upgradeNeeded(state, {
      volumesFor: layout.volumesFor,
      settingsVersion: latestSettingsVersion(ctx.additive?.migrations ?? SETTINGS_MIGRATIONS),
    })
  ) {
    await runInit(
      {
        docker: ctx.docker,
        project: ctx.project,
        paths: ctx.paths,
        say: ctx.say,
        now,
        calledByUp: true,
        ...ctx.additive,
      },
      {},
    );
    ({ settings, state } = await loadDeployment(ctx));
  }
  const definition = await assertDefinition(ctx, settings, state);

  // ---- 3. the machine: memory, ports, networks
  await assertMachine(ctx, settings, definition, options.acceptLowMemory);

  // ---- 4. the images, pinned by digest into the settings file
  await pinImages(ctx, settings, options.build);

  // ---- 5. the same checks on the real definition (real digests), then start
  const real = await definition.render();
  assertComposeRules(real, mode);
  assertFactsAgree(real, state);
  const expected = Object.keys(real['services'] ?? {});
  ctx.say(`Starting ${ctx.project} (${mode})...`);
  const started = Date.now();
  const head = composeHead(ctx.project, mode, ctx.paths.settings);
  const environment = composeRunOptions(mode, settings);
  const up = await ctx.docker.run(
    [...head, 'up', '-d', '--wait', '--wait-timeout', String(options.waitTimeoutSeconds)],
    environment,
  );

  // ---- 6. every health state, and the exit code of migrate
  const ps = await ctx.docker.run([...head, 'ps', '--all', '--format', 'json'], environment);
  const verdict = judgeHealth(parsePs(ps.stdout), expected);
  if (up.code !== 0 || verdict.problems.length > 0) {
    const lines: string[] = [...verdict.problems];
    for (const service of expected) {
      if (!verdict.problems.some((p) => p.startsWith(`${service}:`))) continue;
      const logs = await ctx.docker.run(
        [...head, 'logs', '--no-color', '--tail', '40', service],
        environment,
      );
      lines.push(`--- last log lines of ${service} ---`, ...lastLines(`${logs.stdout}\n${logs.stderr}`, 40));
    }
    // The root cause comes first: a one-shot that really ran and exited non-zero. When minio-init failed, compose stops the rest of the start, so migrate may show as not finished only because of that.
    const ranAndFailed = (service: string): boolean =>
      verdict.problems.some(
        (p) => p.startsWith(`${service}: exited, exit code `) && !p.includes('exit code 0 '),
      );
    // T8 P6-3: the object store's one-shot ends non-zero; the core, the ops-api and everything that waits for it were NOT started (their `depends_on` is service_completed_successfully)
    if (ranAndFailed('minio-init') && !ranAndFailed('migrate'))
      throw new SelfhostError(
        'MINIO_INIT_FAILED',
        'The object store setup step (minio-init) did not finish cleanly, so the application was not started.',
        'Read the lines below (they name the step that failed). A wrong or changed MinIO administrator credential, an unreachable MinIO or a policy it refused are the usual causes; fix that, then run pnpm selfhost:up again. Your stored objects are untouched.',
        lines,
      );
    if (verdict.problems.some((p) => p.startsWith('migrate:')))
      throw new SelfhostError(
        'MIGRATE_FAILED',
        'The database setup step (migrate) did not finish cleanly, so the application was not started.',
        'Read the lines below, fix what they name, then run pnpm selfhost:up again.',
        lines,
      );
    throw new SelfhostError(
      'SELFHOST_UNHEALTHY',
      `Not every service became healthy within ${String(options.waitTimeoutSeconds)} seconds.`,
      'Read the lines below. pnpm selfhost:status shows the current state; pnpm selfhost:down stops everything and keeps your data.',
      lines,
    );
  }

  // everything runs again, whatever a killed backup had left stopped
  rmSync(join(ctx.paths.generated, BACKUP_MARKER), { force: true });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const origins = originsFor(settings);
  ctx.say(
    `${ctx.project} is running (${mode}); every service is healthy and the database setup finished cleanly (${seconds} s).`,
  );
  ctx.say('');
  ctx.say(
    'Open these in your browser (the first visit shows a certificate warning, which is expected: see the README):',
  );
  ctx.say(`  Website        ${origins.site}`);
  ctx.say(`  Student app    ${origins.app}`);
  ctx.say(`  Back office    ${origins.ops}`);
  if (origins.mail !== undefined) {
    ctx.say('');
    ctx.say('Every email the platform sends (sign-in codes) lands in Mailpit; nothing leaves this computer:');
    ctx.say(`  Mail viewer    ${origins.mail}`);
  }
  ctx.say('');
  ctx.say('Stop it with: pnpm selfhost:down   (your data is kept)');
}
