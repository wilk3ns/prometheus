import { describe, expect, it } from 'vitest';
import { WorkflowInterrupted } from '../src/modules/vault/app/ports.js';
import type { DurableIo } from '../src/modules/apps/index.js';
import { build, sandboxOk } from './support/wf04-fakes.js';

/** A durable-engine stand-in: a step that completed is replayed from its checkpoint (JSON round trip), never re-run. */
function replayingIo(cache: Map<string, string>, interruptAt?: string): DurableIo {
  return {
    step: async (name, fn, ..._durable) => {
      const hit = cache.get(name);
      if (hit !== undefined) return JSON.parse(hit) as Awaited<ReturnType<typeof fn>>;
      if (name === interruptAt) throw new WorkflowInterrupted();
      const out = await fn();
      cache.set(name, JSON.stringify(out) ?? 'null');
      return out;
    },
    sleep: () => Promise.resolve(),
  };
}

const run = (t: ReturnType<typeof build>, io: DurableIo) =>
  t.validator.run(io, t.work.documentId, {
    run: (id, handling) => t.validator.sandboxJob(io, id, handling),
  });

/**
 * [T6-M-A1][architect A-2] the registry is read ONCE, in the `claim` step, and travels in its checkpointed output (and into the sandbox
 * child as an argument). A deploy that swaps a registry row between a crash and the recovery must not change what the run does: it
 * replays with the handling it claimed. CONTROL: the same swapped registry on a run that has no checkpoint takes the new handling.
 */
describe('[T6-M-A1][A-2] WF-04 recovery across a registry change', () => {
  const GENERAL = { kind: 'GENERAL_VLM', expected: ['TRANSCRIPT'] } as const;

  it('crash after claim, registry row swapped GENERAL_VLM -> HUMAN_ONLY, recovery: the sandbox job still asks for the preview and the model still reads it', async () => {
    const cache = new Map<string, string>();
    const before = build({ type: 'TRANSCRIPT_OF_RECORDS', handling: GENERAL });
    await expect(run(before, replayingIo(cache, 'sandbox-job'))).rejects.toBeInstanceOf(WorkflowInterrupted);
    expect([...cache.keys()]).toEqual(['claim']);

    const after = build({
      type: 'TRANSCRIPT_OF_RECORDS',
      handling: { kind: 'HUMAN_ONLY' }, // what the swapped registry would now answer at `claim`
      sandbox: sandboxOk,
    });
    const recoveryIo = replayingIo(cache);
    await run(after, recoveryIo);
    expect(after.jobs[0]?.preview_put_url).toBeDefined();
    expect(after.calls).toContain('vlm');
  });

  it('CONTROL: without the checkpoint the swapped handling applies (no preview, no model): the snapshot is what carried the old one', async () => {
    const fresh = build({ type: 'TRANSCRIPT_OF_RECORDS', handling: { kind: 'HUMAN_ONLY' } });
    await run(fresh, replayingIo(new Map()));
    expect(fresh.jobs[0]?.preview_put_url).toBeUndefined();
    expect(fresh.jobs[0]?.preview_put_headers).toBeUndefined();
    expect(fresh.calls).not.toContain('vlm');
  });
});
