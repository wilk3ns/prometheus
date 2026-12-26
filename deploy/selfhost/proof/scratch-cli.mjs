// T8 P6-1: the ONLY way the proofs of this part run a selfhost command. It points the CLI at a SCRATCH project and refuses everything else, BEFORE the command starts:
//   node deploy/selfhost/proof/scratch-cli.mjs <tree> <project> <init|up|down|status|trust> [options]
// `<tree>` is the repository root whose CLI runs (this one, or a `git archive` copy of an older commit); `<project>` must be a probe project, `prometheus-probe-p<part>...`. The project name is passed ONLY through
// SELFHOST_PROJECT (the CLI's own door), any value the caller's environment had is replaced, and the CLI refuses a name outside its allow-list a second time (`PROJECT_NAME_REFUSED`). There is no default:
// a missing or other project name stops here with exit 2 and runs nothing, so a command can never fall back to `prometheus-selfhost`.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/** The same pattern as `PROBE_PROJECT` of `cli/layout.ts` (a test compares the two sources): any part, never a real project. */
export const SCRATCH = /^prometheus-probe-p[0-9][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Throws unless `project` is a scratch project of this part. */
export function assertScratch(project) {
  if (typeof project !== 'string' || !SCRATCH.test(project))
    throw new Error(
      `refused: "${String(project)}" is not a scratch project (prometheus-probe-p<part>...); nothing was run`,
    );
  return project;
}

/** Runs one CLI command of `tree` on a scratch project. Returns { code, out, err }. */
export function runScratch(tree, project, args, options = {}) {
  assertScratch(project);
  console.log(`[scratch-cli] project resolves to ${project} | tree ${tree} | selfhost ${args.join(' ')}`);
  const result = spawnSync(
    process.execPath,
    [
      '--conditions=@prometheus/source',
      '--import',
      'tsx',
      join(tree, 'deploy', 'selfhost', 'cli', 'run.ts'),
      ...args,
    ],
    {
      cwd: tree,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, SELFHOST_PROJECT: project },
      ...options,
    },
  );
  return { code: result.status ?? 1, out: result.stdout ?? '', err: result.stderr ?? '' };
}

if (
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('scratch-cli.mjs')
) {
  const [tree, project, ...args] = process.argv.slice(2);
  try {
    assertScratch(project);
    if (tree === undefined || args.length === 0)
      throw new Error('usage: scratch-cli.mjs <tree> <project> <command> [options]');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  const result = runScratch(tree, project, args);
  process.stdout.write(result.out);
  process.stderr.write(result.err);
  process.exit(result.code);
}
