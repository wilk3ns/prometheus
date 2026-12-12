/**
 * Child process of dbos-wf02-replay.it.ts (reviewer H-1, TC-18 1.3 / 6.3): slimmed WF-02 on the REAL DBOS engine with the in-memory port
 * fakes of `blueprint-fakes.ts`. The parent kills this process (SIGKILL by itself, at the entry of the step named in CRASH_BEFORE) and
 * starts it again; the restarted process joins the same workflow through the SWEEP path (`BlueprintStarter.start`, the same
 * `blueprint:{app}:{attempt}` id) and the engine resumes from the recorded steps.
 *
 * argv: <scenario ELIGIBLE|RECHECK> <applicationId>. env: CURSOR_FILE (how many Wiki reads were answered: the Wiki outlives a crash),
 * EFFECT_LOG (one line per `applyEligible` execution, across processes), CRASH_BEFORE (step name, first process only).
 * Prints one JSON line `{ outcome, workflowId }`.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DBOS } from '@dbos-inc/dbos-sdk';
import { launchCoreDurable, shutdownCoreDurable } from '../../src/durable/dbos.js';
import { toUuid, type DurableIo, type Uuid } from '../../src/durable/durable-types.js';
import { BlueprintResolver, type BlueprintOutcome } from '../../src/modules/apps/index.js';
import {
  blueprintWorkflowId,
  registerBlueprintWorkflow,
} from '../../src/modules/apps/infra/dbos-blueprint.js';
import { build, REFS } from './blueprint-fakes.js';

const env = (n: string): string => {
  const v = process.env[n];
  if (v === undefined || v === '') throw new Error(`env ${n} missing`);
  return v;
};
const dbosUrl = `postgres://dbos_sys:${encodeURIComponent(env('DBOS_SYS_PASSWORD'))}@${env('PG_HOST')}:${env('PG_PORT')}/${env('PG_DATABASE')}?sslmode=disable`;
const scenario = process.argv[2];
const applicationId: Uuid = toUuid(process.argv[3] ?? '');
const cursorFile = env('CURSOR_FILE');
const effectLog = env('EFFECT_LOG');
const crashBefore = process.env['CRASH_BEFORE'] ?? '';

/** The Wiki's answers advance with every read, in whichever process reads: the cursor lives in a file. */
const roundCursor = (): number => {
  const at = existsSync(cursorFile) ? Number(readFileSync(cursorFile, 'utf8')) : 0;
  writeFileSync(cursorFile, String(at + 1));
  return at;
};

/** RECHECK: the program node moves to version 3 between the poll and the first compile, then holds still. */
const MOVED = REFS.map((r) => (r.layer === 'PROGRAM_SPEC' ? { ...r, version: 3 } : r));
const rounds =
  scenario === 'RECHECK'
    ? [{ refs: REFS }, { refs: MOVED }, { refs: MOVED }, { refs: MOVED }]
    : [{ refs: REFS }];

const world = build({ rounds, roundCursor, tuning: { pollMs: 200 } });

const dieAt = (io: DurableIo): DurableIo => ({
  step: (name, fn, ...durable) => {
    if (name === crashBefore) process.kill(process.pid, 'SIGKILL');
    return io.step(name, fn, ...durable);
  },
  sleep: (ms) => io.sleep(ms),
});

class CrashingResolver extends BlueprintResolver {
  override resolve(io: DurableIo, id: Uuid): Promise<BlueprintOutcome> {
    return super.resolve(dieAt(io), id);
  }
}

const store = {
  ...world.deps.store,
  applyEligible: (...args: Parameters<typeof world.deps.store.applyEligible>) => {
    appendFileSync(effectLog, 'applyEligible\n');
    return world.deps.store.applyEligible(...args);
  },
};
const starter = registerBlueprintWorkflow(
  new CrashingResolver({ ...world.deps, store }),
  () => Promise.resolve(1),
  { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
);

await launchCoreDurable(dbosUrl);
await starter.start(applicationId); // the post-commit call and the WF-21 sweep take this same path
const workflowId = blueprintWorkflowId(applicationId, 1);
const outcome = await DBOS.retrieveWorkflow<BlueprintOutcome>(workflowId).getResult();
await shutdownCoreDurable();
console.log(JSON.stringify({ outcome, workflowId }));
process.exit(0);
