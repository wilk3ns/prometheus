import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runAdmin, type AdminCommand } from './admin.js';
import { runBackup, runErasuresExport } from './backup/backup.js';
import { confirmRestore, runRestore } from './backup/restore.js';
import { runSecret, type SecretCommand } from './secret.js';
import { runSeedAzLaunch } from './seed.js';
import { DockerCli } from './docker.js';
import { EXIT, SelfhostError, renderRefusal, type ExitStatus } from './errors.js';
import { runDown } from './down.js';
import { runInit } from './init.js';
import type { InitFlags } from './init-plan.js';
import { pathsFor, resolveProject } from './layout.js';
import { acquireLock } from './lock.js';
import { dockerPortOwner, firstOwner, probeLoopbackPort, windowsPortOwner } from './ports.js';
import { runStatus } from './status.js';
import { runTrust } from './trust.js';
import { runUp } from './up.js';
import type { EdgeMode } from './init-state.js';

const HELP = `Prometheus self-hosted deployment

  pnpm selfhost:init     set the deployment up (volumes, secrets, certificates, settings). Safe to run again.
  pnpm selfhost:up       build the images if needed, check the machine, start everything, wait until it is healthy
  pnpm selfhost:status   show what is running, its mode, versions and certificate dates
  pnpm selfhost:down     stop everything; your data is kept
  pnpm selfhost:backup   one encrypted copy of data, files, secrets and certificates (the site pauses while it runs); --erasures-only exports the record of erasures now (the application does it daily)
  pnpm selfhost:restore  bring a backup into an EMPTY deployment; with --confirm <project> alone: the list of a live restore is done
  pnpm selfhost:secret   rotate <name> | set <name> (value on standard input) | resume [--build] (--accept-low-memory on any)
  pnpm selfhost:admin    enroll | finish | suspend | revoke-credential (back-office administrators)
  pnpm seed:az-launch    put the launch catalogue into the running application
  pnpm selfhost:trust    optional: trust this deployment's certificate in Windows (--show explains; --remove undoes)

init options   --domain <name>  --edge-mode <localhost|acme|cloudflare>  --https-port <n>  --http-port <n>  --mailpit-port <n>  --no-rehearsal
               --erasures-dir <folder>   where the daily record of erasures goes (default: prometheus-erasures in your user folder)
up options    --build  --accept-low-memory  --wait-timeout <seconds>
down options   --purge-data --confirm <project>   (erases ALL data of the deployment; never the default)
               after a backup the record of erasures is exported first; --no-erasures-export leaves that out
backup options --out <dir> --passphrase-file <file>, or --erasures-only
restore options --from <backup dir> --passphrase-file <file> --confirm <project> [--erasures <dir>] [--accept-missing-erasures] [--accept-stale-erasures]
               or --confirm <project> alone
admin options  enroll --email --name --role --reason --out <file>; finish --state <file> --response <file> --reason;
               suspend --email --reason; revoke-credential --credential <id> --reason
trust options  --show  --remove`;

const EDGE_MODES: readonly string[] = ['localhost', 'acme', 'cloudflare'];

function usage(sentence: string): SelfhostError {
  return new SelfhostError(
    'USAGE',
    sentence,
    'Run pnpm selfhost:init --help for the list of commands and options.',
  );
}

function numberOption(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw usage(`${name} needs a whole number, not "${value}".`);
  return Number(value);
}

async function typed(project: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) return undefined;
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (
      await lines.question(
        `This ERASES every database row, file, secret and certificate of ${project}. Type the project name to continue: `,
      )
    ).trim();
  } finally {
    lines.close();
  }
}

/** From the file named, or the pipe; never from the command line, where the shell keeps it. */
function passphraseFrom(path: string | undefined): string {
  if (path === undefined && process.stdin.isTTY) throw usage('--passphrase-file <file> is needed.');
  try {
    return readFileSync(path === undefined ? 0 : path, 'utf8').replace(/\r?\n$/, '');
  } catch {
    throw usage('The passphrase file could not be read.');
  }
}

function needed(name: string, value: string | undefined): string {
  if (value === undefined || value === '') throw usage(`--${name} is needed.`);
  return value;
}

/** A path as the founder typed it: relative to the folder the command was run from, not to the program's. */
const here = (path: string): string => resolve(process.env['INIT_CWD'] ?? process.cwd(), path);

function secretCommand(
  positionals: readonly string[],
  flags: { readonly build: boolean; readonly acceptLowMemory: boolean },
): SecretCommand {
  const [action, name, ...rest] = positionals;
  const { acceptLowMemory } = flags;
  if (flags.build && action !== 'resume')
    throw usage('--build goes with selfhost:secret resume only (selfhost:up --build builds otherwise).');
  if (rest.length === 0) {
    if (action === 'resume' && name === undefined) return { action, build: flags.build, acceptLowMemory };
    if (action === 'rotate' && name !== undefined) return { action, name, acceptLowMemory };
    if (action === 'set' && name !== undefined) {
      if (process.stdin.isTTY)
        throw usage(
          'set reads the value from standard input, for example: Get-Content -Raw key.txt | pnpm selfhost:secret set <name>',
        );
      return { action, name, value: readFileSync(0, 'utf8').replace(/\r?\n$/, ''), acceptLowMemory };
    }
  }
  throw usage(
    'Use: selfhost:secret rotate <name> | set <name> | resume (a value is never given on the command line).',
  );
}

function adminCommand(positionals: readonly string[], o: Readonly<Record<string, unknown>>): AdminCommand {
  const text = (name: string): string => needed(name, o[name] as string | undefined);
  const [action, ...rest] = positionals;
  if (rest.length === 0) {
    if (action === 'enroll')
      return {
        action: 'ENROLL',
        email: text('email'),
        name: text('name'),
        role: text('role'),
        reason: text('reason'),
        out: here(text('out')),
      };
    if (action === 'finish')
      return {
        action: 'ENROLL_FINISH',
        state: here(text('state')),
        response: here(text('response')),
        reason: text('reason'),
      };
    if (action === 'suspend') return { action: 'SUSPEND', email: text('email'), reason: text('reason') };
    if (action === 'revoke-credential')
      return { action: 'REVOKE_CREDENTIAL', credentialId: text('credential'), reason: text('reason') };
  }
  throw usage('Use: selfhost:admin enroll | finish | suspend | revoke-credential.');
}

export async function main(argv: readonly string[]): Promise<ExitStatus> {
  const args = argv.filter((arg, index) => !(index === 0 && arg === '--'));
  const command = args[0];
  const say = (line: string): void => {
    console.log(line);
  };
  if (command === undefined || command === '--help' || command === 'help' || args.includes('--help')) {
    say(HELP);
    return command === undefined ? EXIT.usage : EXIT.ok;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: args.slice(1),
      options: {
        domain: { type: 'string' },
        'edge-mode': { type: 'string' },
        'https-port': { type: 'string' },
        'http-port': { type: 'string' },
        'mailpit-port': { type: 'string' },
        'no-rehearsal': { type: 'boolean' },
        build: { type: 'boolean' },
        'accept-low-memory': { type: 'boolean' },
        'wait-timeout': { type: 'string' },
        'purge-data': { type: 'boolean' },
        confirm: { type: 'string' },
        show: { type: 'boolean' },
        remove: { type: 'boolean' },
        out: { type: 'string' },
        'passphrase-file': { type: 'string' },
        'erasures-only': { type: 'boolean' },
        'erasures-dir': { type: 'string' },
        'no-erasures-export': { type: 'boolean' },
        from: { type: 'string' },
        erasures: { type: 'string' },
        'accept-missing-erasures': { type: 'boolean' },
        'accept-stale-erasures': { type: 'boolean' },
        email: { type: 'string' },
        name: { type: 'string' },
        role: { type: 'string' },
        reason: { type: 'string' },
        state: { type: 'string' },
        response: { type: 'string' },
        credential: { type: 'string' },
      },
      allowPositionals: command === 'secret' || command === 'admin',
    });
  } catch (error) {
    throw usage((error as Error).message.split('\n')[0] ?? 'The options could not be read.');
  }
  const o = parsed.values;
  const project = resolveProject(process.env['SELFHOST_PROJECT']);
  const paths = pathsFor(project);
  const docker = new DockerCli();

  if (command === 'status') return runStatus({ docker, project, paths, say });

  const commands = [
    'init',
    'up',
    'down',
    'trust',
    'backup',
    'restore',
    'secret',
    'admin',
    'seed-az-launch',
  ] as const;
  if (!(commands as readonly string[]).includes(command))
    throw usage(`"${command}" is not a selfhost command.`);
  const ops = { docker, project, paths, say };
  const probes = {
    probePort: probeLoopbackPort,
    portOwner: firstOwner(dockerPortOwner(docker), windowsPortOwner()),
  };
  const lock = acquireLock(paths.lock, `selfhost:${command}`, { note: say });
  try {
    switch (command as (typeof commands)[number]) {
      case 'init': {
        const edgeMode = o['edge-mode'];
        if (edgeMode !== undefined && !EDGE_MODES.includes(edgeMode))
          throw usage(`--edge-mode must be one of ${EDGE_MODES.join(', ')}.`);
        const flags: InitFlags = {
          ...(o['no-rehearsal'] === true ? { mode: 'live' as const } : {}),
          ...(edgeMode === undefined ? {} : { edgeMode: edgeMode as EdgeMode }),
          ...(o.domain === undefined ? {} : { domain: o.domain }),
          ...(o['erasures-dir'] === undefined ? {} : { erasuresDir: here(o['erasures-dir']) }),
          ...optionalPort('httpsPort', numberOption('--https-port', o['https-port'])),
          ...optionalPort('httpPort', numberOption('--http-port', o['http-port'])),
          ...optionalPort('mailpitPort', numberOption('--mailpit-port', o['mailpit-port'])),
        };
        await runInit({ docker, project, paths, say }, flags);
        return EXIT.ok;
      }
      case 'up':
        await runUp(
          { ...ops, ...probes },
          {
            build: o.build === true,
            acceptLowMemory: o['accept-low-memory'] === true,
            waitTimeoutSeconds: numberOption('--wait-timeout', o['wait-timeout']) ?? 300,
          },
        );
        return EXIT.ok;
      case 'down': {
        const purge = o['purge-data'] === true;
        const confirm = o.confirm ?? (purge ? await typed(project) : undefined);
        await runDown(ops, {
          purgeData: purge,
          confirm,
          withoutErasuresExport: o['no-erasures-export'] === true,
          exportErasures: () => runErasuresExport(ops),
        });
        return EXIT.ok;
      }
      case 'backup':
        await (o['erasures-only'] === true
          ? runErasuresExport(ops)
          : runBackup(ops, {
              out: here(needed('out', o.out)),
              passphrase: passphraseFrom(o['passphrase-file']),
            }));
        return EXIT.ok;
      case 'restore':
        if (o.from === undefined && o.confirm !== undefined) {
          await confirmRestore(ops, o.confirm);
          return EXIT.ok;
        }
        await runRestore(
          { ...ops, ...probes },
          {
            from: here(needed('from', o.from)),
            passphrase: passphraseFrom(o['passphrase-file']),
            confirm: o.confirm,
            acceptMissingErasures: o['accept-missing-erasures'] === true,
            acceptStaleErasures: o['accept-stale-erasures'] === true,
            ...(o.erasures === undefined ? {} : { erasures: here(o.erasures) }),
          },
        );
        return EXIT.ok;
      case 'secret':
        await runSecret(
          { ...ops, ...probes },
          secretCommand(parsed.positionals, {
            build: o.build === true,
            acceptLowMemory: o['accept-low-memory'] === true,
          }),
        );
        return EXIT.ok;
      case 'admin':
        await runAdmin(ops, adminCommand(parsed.positionals, o));
        return EXIT.ok;
      case 'seed-az-launch':
        await runSeedAzLaunch(ops);
        return EXIT.ok;
      case 'trust':
        await runTrust({ docker, project, paths, say }, { show: o.show === true, remove: o.remove === true });
        return EXIT.ok;
    }
  } finally {
    lock.release();
  }
}

function optionalPort<K extends 'httpsPort' | 'httpPort' | 'mailpitPort'>(
  key: K,
  value: number | undefined,
): Partial<Record<K, number>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, number>);
}

/** The entry: an expected problem is three plain lines and an exit code; anything else is one line, with the technical trace only when asked for. */
export async function run(argv: readonly string[]): Promise<void> {
  try {
    process.exitCode = await main(argv);
  } catch (error) {
    if (error instanceof SelfhostError) {
      console.error(renderRefusal(error));
      process.exitCode = error.status;
    } else {
      console.error(`Unexpected problem: ${error instanceof Error ? error.message : String(error)}`);
      console.error(
        'This is a bug, not something you did. Run the command again with SELFHOST_DEBUG=1 for the technical details.',
      );
      if (process.env['SELFHOST_DEBUG'] === '1' && error instanceof Error) console.error(error.stack);
      process.exitCode = EXIT.unexpected;
    }
  }
}
