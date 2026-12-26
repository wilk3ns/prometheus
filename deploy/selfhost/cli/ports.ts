import { connect, createServer } from 'node:net';
import { runCommand, type Docker } from './docker.js';
import { SelfhostError } from './errors.js';

/** Is the port free on the loopback address the stack publishes on (the only address it ever uses)? */
export type PortProbe = (port: number) => Promise<boolean>;

export interface PortSockets {
  /** Tries to listen on 127.0.0.1: `undefined` when it could, else the error code. */
  readonly bindError: (port: number) => Promise<string | undefined>;
  /** Does anything accept a connection on 127.0.0.1? */
  readonly answers: (port: number) => Promise<boolean>;
  readonly platform: NodeJS.Platform;
}

const loopbackSockets: PortSockets = {
  bindError: (port) =>
    new Promise((resolve) => {
      const server = createServer();
      server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'UNKNOWN'));
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
        server.close(() => resolve(undefined));
      });
    }),
  answers: (port) =>
    new Promise((resolve) => {
      const socket = connect({ port, host: '127.0.0.1' });
      const done = (answered: boolean): void => {
        socket.destroy();
        resolve(answered);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(2000, () => done(true));
    }),
  platform: process.platform,
};

/**
 * A bind is the witness, except where the system forbids THIS user the port: outside Windows an ordinary user cannot listen below 1024, while the Docker daemon (root) can. A refusal to bind then says
 * nothing about who holds the port, so a connection is tried instead. On Windows the same error means a reserved range, which Docker cannot use either: it stays "taken".
 */
export const createPortProbe =
  (sockets: PortSockets = loopbackSockets): PortProbe =>
  async (port) => {
    const error = await sockets.bindError(port);
    if (error === undefined) return true;
    if (error !== 'EACCES' || sockets.platform === 'win32') return false;
    return !(await sockets.answers(port));
  };

export const probeLoopbackPort: PortProbe = createPortProbe();

/** Who holds a port: a program of Windows or a container of Docker, in words. `undefined` when nothing can be named. */
export type PortOwner = (port: number) => Promise<string | undefined>;

export function windowsPortOwner(): PortOwner {
  return async (port) => {
    if (process.platform !== 'win32') return undefined;
    const script = `$c = Get-NetTCPConnection -State Listen -LocalPort ${String(port)} -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; if ($p) { $p.ProcessName } }`;
    const result = await runCommand('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeoutMs: 15_000,
    });
    const name = result.stdout.trim().split(/\r?\n/)[0]?.trim();
    return result.code === 0 && name !== undefined && name !== '' ? `the program "${name}"` : undefined;
  };
}

/** A running container that publishes the port on the host (Docker shows it in the container's port list). */
export function dockerPortOwner(docker: Docker): PortOwner {
  return async (port) => {
    const result = await docker.run(['ps', '--format', '{{.Names}}|{{.Ports}}']);
    if (result.code !== 0) return undefined;
    for (const line of result.stdout.split(/\r?\n/)) {
      const [name = '', ports = ''] = line.split('|');
      if (new RegExp(`(^|[ ,])(127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::\\]):${String(port)}->`).test(ports))
        return `the Docker container "${name}"`;
    }
    return undefined;
  };
}

export const firstOwner =
  (...owners: PortOwner[]): PortOwner =>
  async (port) => {
    for (const owner of owners) {
      const name = await owner(port);
      if (name !== undefined) return name;
    }
    return undefined;
  };

export interface PortCheck {
  readonly port: number;
  readonly purpose: string;
  /** The setting the founder changes to move it (for the next step). */
  readonly flag: string;
}

/**
 * Every port the stack publishes must be free on 127.0.0.1, unless the stack's own containers already hold it (a second `up`). Names the program or container when it can, offers the setting and stops
 * NOTHING itself: it only ever reports.
 */
export async function assertPortsFree(
  checks: readonly PortCheck[],
  probe: PortProbe,
  owner: PortOwner,
  ownContainerPorts: ReadonlySet<number>,
): Promise<void> {
  for (const check of checks) {
    if (ownContainerPorts.has(check.port)) continue;
    // two witnesses: a bind on 127.0.0.1 (a program already on it), and the listener table (Windows lets a bind succeed beside a wildcard listener, so only the table shows that one)
    const who = await owner(check.port);
    if ((await probe(check.port)) && who === undefined) continue;
    const suggested = check.port === 443 ? 8443 : check.port === 80 ? 8080 : check.port + 1;
    throw new SelfhostError(
      'SELFHOST_PORT_IN_USE',
      `Port ${String(check.port)} (${check.purpose}) is already used on this computer${who === undefined ? ', and I could not tell by what' : ` by ${who}`}.`,
      `Nothing was stopped. Either close that program yourself, or choose another port: pnpm selfhost:init ${check.flag} ${String(suggested)}`,
    );
  }
}
