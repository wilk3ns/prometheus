// T8 P6-7: how much memory the running stack really uses. Samples every container of a project until the stop file appears:
//   node deploy/selfhost/proof/memory-sample.mjs <project> <out.json> <stop-file> [label]
// For each service it keeps the largest WORKING SET seen (`docker stats`: usage without the file cache the kernel can take back) and the largest cgroup PEAK (`memory.peak`, the kernel's own high-water mark,
// file cache included, so an upper bound), and for the whole stack the largest sum of one sample. Read-only; its one helper is `<project>-memsample`.
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';

const [project, out, stopFile, label = 'sample'] = process.argv.slice(2);
if (project === undefined || out === undefined || stopFile === undefined)
  throw new Error('usage: memory-sample.mjs <project> <out.json> <stop-file> [label]');

const docker = (args) =>
  spawnSync('docker', args, { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
const UNITS = { B: 1 / 1048576, KiB: 1 / 1024, MiB: 1, GiB: 1024 };
const toMiB = (text) => {
  const m = /^([\d.]+)([KMG]?i?B)/.exec(text);
  return m === null ? 0 : Number(m[1]) * (UNITS[m[2]] ?? 0);
};
const round = (n) => Math.round(n * 10) / 10;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const result = { label, project, samples: 0, total: 0, totalAt: '', services: {} };
while (!existsSync(stopFile)) {
  const list = docker([
    'ps',
    '--no-trunc',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--format',
    '{{.ID}} {{.Label "com.docker.compose.service"}}',
  ])
    .stdout.split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '));
  if (list.length === 0) {
    await sleep(2000);
    continue;
  }
  const stats = docker([
    'stats',
    '--no-stream',
    '--no-trunc',
    '--format',
    '{{.ID}} {{.MemUsage}}',
    ...list.map(([id]) => id),
  ])
    .stdout.split('\n')
    .filter(Boolean);
  const peaks = docker([
    'run',
    '--rm',
    '--name',
    `${project}-memsample`,
    '--network',
    'none',
    '--cgroupns',
    'host',
    '-v',
    '/sys/fs/cgroup:/cg:ro',
    'node:24-alpine',
    'sh',
    '-c',
    `for id in ${list.map(([id]) => id).join(' ')}; do echo "$id $(cat /cg/docker/$id/memory.peak 2>/dev/null || echo 0)"; done`,
  ]).stdout.split('\n');
  let total = 0;
  for (const [id, service] of list) {
    const entry = (result.services[service] ??= { workingSet: 0, cgroupPeak: 0 });
    const line = stats.find((l) => l.startsWith(id));
    const used = line === undefined ? 0 : toMiB(line.split(' ')[1]);
    total += used;
    entry.workingSet = Math.max(entry.workingSet, round(used));
    const peak = Number(peaks.find((l) => l.startsWith(id))?.split(' ')[1] ?? 0) / 1048576;
    entry.cgroupPeak = Math.max(entry.cgroupPeak, round(peak));
  }
  result.samples += 1;
  if (total > result.total) {
    result.total = round(total);
    result.totalAt = new Date().toISOString();
  }
  writeFileSync(out, JSON.stringify(result, null, 2));
}
