// T8 P6-3: a killed docker test never reaches its `afterAll`, so its probe volumes stay (one project makes 14-17). Every docker test therefore also sweeps the leftovers of an EARLIER run first, by EXACT name:
// only objects whose name starts with the test's own probe prefix, which must itself start with `prometheus-probe-p` (never a real project, never the dev stack).
import { spawnSync } from 'node:child_process';

const docker = (args: string[]): string[] =>
  (
    spawnSync('docker', args, { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } }).stdout ??
    ''
  )
    .split('\n')
    .filter(Boolean);

export function sweepStaleProbes(prefix: string): void {
  if (!/^prometheus-probe-p[0-9][a-z0-9]*-[a-z0-9-]+$/.test(prefix))
    throw new Error(`refused: "${prefix}" is not a probe prefix`);
  for (const name of docker(['ps', '-a', '--format', '{{.Names}}']))
    if (name.startsWith(prefix)) docker(['rm', '-f', name]);
  for (const name of docker(['network', 'ls', '--format', '{{.Name}}']))
    if (name.startsWith(prefix)) docker(['network', 'rm', name]);
  for (const name of docker(['volume', 'ls', '--format', '{{.Name}}']))
    if (name.startsWith(prefix)) docker(['volume', 'rm', name]);
}
