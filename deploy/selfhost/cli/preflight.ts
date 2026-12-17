import type { Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import type { Rendered } from './compose.js';

/** What the whole stack needs free in Docker's virtual machine. Measured idle use is about 380 MiB; the rest is room for Postgres to grow, an image build and the OS cache. */
export const REQUIRED_AVAILABLE_MIB = 2048;

/** MiB Docker's virtual machine reports as available (`MemAvailable`), measured by a throwaway container. `undefined` when it could not be read. */
export async function measureAvailableMiB(docker: Docker, image: string): Promise<number | undefined> {
  const result = await docker.run([
    'run',
    '--rm',
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--entrypoint',
    'sh',
    image,
    '-c',
    'grep MemAvailable /proc/meminfo',
  ]);
  const kib = /MemAvailable:\s+(\d+)\s+kB/.exec(result.stdout)?.[1];
  return result.code === 0 && kib !== undefined ? Math.floor(Number(kib) / 1024) : undefined;
}

export function assertMemory(
  availableMiB: number | undefined,
  acceptLow: boolean,
  say: (line: string) => void,
): void {
  if (availableMiB === undefined) {
    say('Could not measure free memory in Docker; continuing.');
    return;
  }
  if (availableMiB >= REQUIRED_AVAILABLE_MIB) return;
  if (acceptLow) {
    say(
      `Warning: only ${String(availableMiB)} MiB are free in Docker (${String(REQUIRED_AVAILABLE_MIB)} MiB are advised); continuing because --accept-low-memory was given.`,
    );
    return;
  }
  throw new SelfhostError(
    'SELFHOST_MEMORY_LOW',
    `Docker has only ${String(availableMiB)} MiB of memory free and the stack needs about ${String(REQUIRED_AVAILABLE_MIB)} MiB.`,
    'Close other containers (pnpm selfhost:down stops this stack; other projects are yours to stop), or give Docker Desktop more memory in its settings, or add --accept-low-memory.',
  );
}

const ipv4 = (cidr: string): { base: number; size: number } | undefined => {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr);
  if (match === null) return undefined;
  const [a, b, c, d, bits] = match.slice(1).map(Number) as [number, number, number, number, number];
  const size = 2 ** (32 - bits);
  const address = ((a * 256 + b) * 256 + c) * 256 + d;
  return { base: Math.floor(address / size) * size, size };
};

export function subnetsOverlap(a: string, b: string): boolean {
  const left = ipv4(a);
  const right = ipv4(b);
  if (left === undefined || right === undefined) return false;
  return left.base < right.base + right.size && right.base < left.base + left.size;
}

/** The subnets the rendered stack asks for (the networks that carry a fixed address). */
export function requestedSubnets(config: Rendered): { network: string; subnet: string }[] {
  const out: { network: string; subnet: string }[] = [];
  const networks = (config['networks'] ?? {}) as Record<
    string,
    { ipam?: { config?: { subnet?: string }[] } }
  >;
  for (const [name, definition] of Object.entries(networks))
    for (const entry of definition.ipam?.config ?? [])
      if (entry.subnet !== undefined) out.push({ network: name, subnet: entry.subnet });
  return out;
}

/** Docker's other networks: `name|project|subnet,subnet`. */
export async function foreignSubnets(
  docker: Docker,
  project: string,
): Promise<{ name: string; subnet: string }[]> {
  const ids = await docker.run(['network', 'ls', '-q']);
  const list = ids.stdout.split(/\r?\n/).filter((id) => id.trim() !== '');
  if (ids.code !== 0 || list.length === 0) return [];
  const result = await docker.run([
    'network',
    'inspect',
    ...list,
    '--format',
    '{{.Name}}|{{index .Labels "com.docker.compose.project"}}|{{range .IPAM.Config}}{{.Subnet}},{{end}}',
  ]);
  const out: { name: string; subnet: string }[] = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const [name = '', owner = '', subnets = ''] = line.split('|');
    if (owner === project) continue;
    for (const subnet of subnets.split(',').filter((s) => s !== '')) out.push({ name, subnet });
  }
  return out;
}

export function assertSubnetsFree(
  requested: readonly { network: string; subnet: string }[],
  foreign: readonly { name: string; subnet: string }[],
): void {
  for (const want of requested)
    for (const other of foreign)
      if (subnetsOverlap(want.subnet, other.subnet))
        throw new SelfhostError(
          'SUBNET_IN_USE',
          `The stack's internal network ${want.network} (${want.subnet}) overlaps the Docker network "${other.name}" (${other.subnet}).`,
          'Set SELFHOST_DATA_SUBNET, SELFHOST_FRONT_SUBNET and SELFHOST_OPS_FRONT_SUBNET (and the matching addresses) in the settings file to ranges nothing else uses.',
        );
}
