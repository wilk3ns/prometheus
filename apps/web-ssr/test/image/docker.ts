import { execFileSync, spawnSync } from 'node:child_process';

/** The throwaway objects of the web-ssr image tests all carry this prefix; nothing else is ever touched. */
export const PREFIX = process.env['WEB_SSR_IMAGE_PROBE_PREFIX'] ?? 'prometheus-probe-p5b4a';

const env = { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' };

export function docker(args: readonly string[], input?: string): string {
  return execFileSync('docker', args, {
    env,
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function dockerRun(args: readonly string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('docker', args, { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

/** A host path as docker wants it in a -v argument on every platform. */
export const hostPath = (path: string): string => path.replaceAll('\\', '/');

export function assertOwned(name: string): void {
  if (!name.startsWith(`${PREFIX}`))
    throw new Error(`refusing to touch a docker object that is not ours: ${name}`);
}

export function removeContainer(name: string): void {
  assertOwned(name);
  spawnSync('docker', ['rm', '-f', name], { env, stdio: 'ignore' });
}
export function removeVolume(name: string): void {
  assertOwned(name);
  spawnSync('docker', ['volume', 'rm', '-f', name], { env, stdio: 'ignore' });
}
export function removeNetwork(name: string): void {
  assertOwned(name);
  spawnSync('docker', ['network', 'rm', name], { env, stdio: 'ignore' });
}
