import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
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
  pnpm selfhost:trust    optional: trust this deployment's certificate in Windows (--show explains; --remove undoes)

init options   --domain <name>  --edge-mode <localhost|acme|cloudflare>  --https-port <n>  --http-port <n>  --mailpit-port <n>  --no-rehearsal
up options     --build  --accept-low-memory  --wait-timeout <seconds>
down options   --purge-data --confirm <project>   (erases ALL data of the deployment; never the default)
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
      },
      allowPositionals: false,
    });
  } catch (error) {
    throw usage((error as Error).message.split('\n')[0] ?? 'The options could not be read.');
  }
  const o = parsed.values;
  const project = resolveProject(process.env['SELFHOST_PROJECT']);
  const paths = pathsFor(project);
  const docker = new DockerCli();

  if (command === 'status') return runStatus({ docker, project, paths, say });

  if (command !== 'init' && command !== 'up' && command !== 'down' && command !== 'trust')
    throw usage(`"${command}" is not a selfhost command.`);
  const lock = acquireLock(paths.lock, `selfhost:${command}`, { note: say });
  try {
    switch (command) {
      case 'init': {
        const edgeMode = o['edge-mode'];
        if (edgeMode !== undefined && !EDGE_MODES.includes(edgeMode))
          throw usage(`--edge-mode must be one of ${EDGE_MODES.join(', ')}.`);
        const flags: InitFlags = {
          ...(o['no-rehearsal'] === true ? { mode: 'live' as const } : {}),
          ...(edgeMode === undefined ? {} : { edgeMode: edgeMode as EdgeMode }),
          ...(o.domain === undefined ? {} : { domain: o.domain }),
          ...optionalPort('httpsPort', numberOption('--https-port', o['https-port'])),
          ...optionalPort('httpPort', numberOption('--http-port', o['http-port'])),
          ...optionalPort('mailpitPort', numberOption('--mailpit-port', o['mailpit-port'])),
        };
        await runInit({ docker, project, paths, say }, flags);
        return EXIT.ok;
      }
      case 'up':
        await runUp(
          {
            docker,
            project,
            paths,
            say,
            probePort: probeLoopbackPort,
            portOwner: firstOwner(dockerPortOwner(docker), windowsPortOwner()),
          },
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
        await runDown({ docker, project, paths, say }, { purgeData: purge, confirm });
        return EXIT.ok;
      }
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
