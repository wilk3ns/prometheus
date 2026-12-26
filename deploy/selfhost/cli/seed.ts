import { assertDockerUsable } from './docker.js';
import { SelfhostError } from './errors.js';
import { openStack, type OpsContext } from './stack.js';

/** `pnpm seed:az-launch`: the launch catalogue into the running stack's Wiki, by the curator's own code and database login. Safe to run again. */
export async function runSeedAzLaunch(ctx: OpsContext): Promise<void> {
  await assertDockerUsable(ctx.docker);
  const stack = await openStack(ctx);
  const running = await stack.running();
  if (!running.includes('postgres') || !running.includes('curator-net'))
    throw new SelfhostError(
      'SELFHOST_NOT_RUNNING',
      'The application is not running.',
      'Run pnpm selfhost:up first.',
    );
  let output: string;
  try {
    output = (
      await stack.compose(['run', '--rm', '--no-deps', '-T', 'curator', 'node', 'dist-prod/seed-prod.js'])
    ).stdout;
  } catch (error) {
    throw new SelfhostError('SEED_REFUSED', 'The catalogue was not seeded.', 'Read the lines below.', [
      (error as Error).message,
    ]);
  }
  const line = output.split(/\r?\n/).find((l) => l.includes('"command":"seed-az-launch"'));
  if (line === undefined)
    throw new SelfhostError(
      'SEED_REFUSED',
      'The seeding gave no result.',
      'Run pnpm selfhost:status and try again.',
    );
  const { before, after } = JSON.parse(line) as Record<
    'before' | 'after',
    { domains: number; targets: number }
  >;
  ctx.say(
    `Catalogue seeded: ${String(after.domains)} official domains (${String(after.domains - before.domains)} new) and ${String(after.targets)} crawl targets (${String(after.targets - before.targets)} new).`,
  );
}
