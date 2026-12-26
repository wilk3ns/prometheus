import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BACKUP_MARKER } from './backup/marker.js';
import { exportAgeLines } from './backup/export-age.js';
import { assertDockerUsable, type Docker } from './docker.js';
import { exportsIn } from './erasures-folder.js';
import { ERASURES_SETTING } from './settings.js';
import { restoreInterrupted } from './init-state.js';
import { EXIT, type ExitStatus } from './errors.js';
import { IMAGE_ROLES, settingKey } from './images.js';
import { MANIFEST_VOLUMES, composeHead, type Paths } from './layout.js';
import { EXPIRY_WARNING_DAYS, judgeManifest, reportExpiry } from './manifest.js';
import { parsePs, judgeHealth, loadDeployment, originsFor, type ComposeRow } from './up.js';
import { composeRunOptions } from './compose.js';
import { composeServices } from '../service-table.mjs';
import { readTicketCounts, ticketLines } from './ticket-counts.js';
import { readSignatureDatabase, signatureLines } from './signature-status.js';

export interface StatusContext {
  readonly docker: Docker;
  readonly project: string;
  readonly paths: Paths;
  readonly say: (line: string) => void;
  readonly now?: () => Date;
}

/**
 * One line for every service the table knows in this mode, in table order (a removed container is a line too, never an absence), then any container Compose reports that the table does not know. Health is shown only
 * for a running container: what a stopped one reported last says nothing about now.
 */
export function serviceLines(rows: readonly ComposeRow[], services: readonly string[]): string[] {
  const line = (service: string, row: ComposeRow | undefined): string => {
    if (row === undefined) return `  ${service.padEnd(14)} not running (no container)`;
    const health =
      row.State !== 'running' || row.Health === undefined || row.Health === '' ? '' : `, ${row.Health}`;
    const exit = row.State === 'exited' ? `, exit code ${String(row.ExitCode)}` : '';
    return `  ${service.padEnd(14)} ${row.State ?? 'unknown'}${health}${exit}`;
  };
  return [
    ...services.map((service) =>
      line(
        service,
        rows.find((row) => row.Service === service),
      ),
    ),
    ...rows
      .filter((row) => !services.includes(row.Service ?? ''))
      .map((row) => line(row.Service ?? '?', row)),
  ];
}

/** Prints the state of the deployment and returns the exit status: 0 when it is stopped or entirely healthy, 4 when something that should be running is not healthy. Changes nothing. */
export async function runStatus(ctx: StatusContext): Promise<ExitStatus> {
  await assertDockerUsable(ctx.docker);
  const { settings, state, volumes } = await loadDeployment(ctx, { reportRestore: true });
  const now = (ctx.now ?? ((): Date => new Date()))();
  const say = ctx.say;
  say(`Deployment   ${ctx.project}`);
  say(
    `Mode         ${state.mode}${state.mode === 'rehearsal' ? ' (practice run on this computer: no vendor, no real money, no real email)' : ''}`,
  );
  say(`Domain       ${state.domain} (edge: ${state.edgeMode})`);
  // R1 early read M-13: the state of the document pipeline is a named fact, never a silent absence
  say(
    settings.get('DOCUMENT_CHECKING') === 'enabled'
      ? 'Documents    checking is on (a sandbox is configured)'
      : `Documents    checking is ${settings.get('DOCUMENT_CHECKING') === 'disabled' ? 'OFF (a rehearsal setting: uploads answer 503; set DOCUMENT_CHECKING=enabled and SANDBOX_URL to turn it on)' : 'NOT DECIDED (run pnpm selfhost:init, then set DOCUMENT_CHECKING)'}`,
  );
  if (state.restore !== undefined) {
    const refusal = restoreInterrupted(ctx.project);
    say(`RESTORE      INTERRUPTED (started ${state.restore.startedAt}). ${refusal.sentence}`);
    say(`             ${refusal.nextStep}`);
    return EXIT.unhealthy;
  }
  say(`Set up       ${state.completedAt ?? state.createdAt} (generation ${state.generation})`);
  for (const line of exportAgeLines(exportsIn(settings.get(ERASURES_SETTING) ?? ''), now)) say(line);
  if (existsSync(join(ctx.paths.generated, BACKUP_MARKER)))
    say(
      'Backup       a backup is running, or one was killed and left the application stopped: then run pnpm selfhost:up',
    );

  const head = composeHead(ctx.project, state.mode, ctx.paths.settings);
  const environment = composeRunOptions(state.mode, settings);
  const ps = await ctx.docker.run([...head, 'ps', '--all', '--format', 'json'], environment);
  const rows = parsePs(ps.stdout);
  let status: ExitStatus = EXIT.ok;
  say('');
  const expected = composeServices(state.mode);
  say(rows.length === 0 ? 'Services     none are running (pnpm selfhost:up starts them)' : 'Services');
  for (const line of serviceLines(rows, expected)) say(line);
  // a stopped deployment is not a problem; one that runs must run completely
  if (rows.length > 0) {
    const verdict = judgeHealth(rows, expected);
    if (verdict.problems.length > 0) {
      status = EXIT.unhealthy;
      say('');
      say('Problems:');
      for (const problem of verdict.problems) say(`  ${problem}`);
    }
  }

  say('');
  const counts = await readTicketCounts(ctx.docker, head, environment, rows);
  for (const line of ticketLines(counts, settings.get('OPS_ALERTS') === 'disabled')) say(line);

  say('');
  for (const line of signatureLines(await readSignatureDatabase(ctx.docker, head, environment, rows), now))
    say(line);

  say('');
  say('Images');
  for (const role of IMAGE_ROLES)
    say(
      `  ${role.padEnd(12)} ${(settings.get(settingKey(role)) ?? 'not built yet').replace(/^.*@sha256:/, 'sha256:').slice(0, 19)}`,
    );

  const seen = await volumes.inspect(MANIFEST_VOLUMES);
  const expiry = reportExpiry(seen, now.getTime());
  say('');
  if (expiry.expired.length > 0) {
    say(`Certificates EXPIRED: ${expiry.expired.join(', ')}. Run pnpm selfhost:init to renew them.`);
    status = EXIT.unhealthy;
  } else if (expiry.expiring.length > 0)
    say(
      `Certificates expire soon (warning at ${String(EXPIRY_WARNING_DAYS)} days): ${expiry.expiring.map((e) => `${e.path} in ${String(e.days)} days`).join(', ')}. Run pnpm selfhost:init to renew them.`,
    );
  else if (expiry.soonest !== undefined)
    say(`Certificates  valid; the first to expire does so in ${String(expiry.soonest.days)} days`);

  const findings = judgeManifest(state.files, seen);
  const problems =
    findings.missing.length + findings.contentChanged.length + findings.permissionsWrong.length;
  say(
    problems === 0
      ? 'Secret files  all present, with the owners and modes init gave them'
      : `Secret files  ${String(problems)} problem(s): run pnpm selfhost:init (it repairs owners and modes) or see the README`,
  );
  if (problems > 0) status = EXIT.unhealthy;

  const origins = originsFor(settings);
  say('');
  say(`Website      ${origins.site}`);
  say(`Student app  ${origins.app}`);
  say(`Back office  ${origins.ops}`);
  if (origins.mail !== undefined) say(`Mail viewer  ${origins.mail}`);
  return status;
}
