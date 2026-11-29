import type { WikiLayer } from '@prometheus/contracts';
import type { GoldenPlan } from './golden-mapping.js';
import { MATCHER_INPUT_PATHS } from './golden-provenance.js';
import { getPath, sameValue } from './paths.js';
import type { DualPassCurator, NodeTarget } from './pipeline.js';

/**
 * Opt-in live benchmark (`eval:wiki-live`, ENG-T3 §0.2 carried T2 item): runs the dual-pass pipeline
 * (Agent A deep_extract -> validator -> Agent B deep_verify -> publish gate) with `AI_MODE=live` on the stored
 * snapshots of the golden PoliMi / WUT program targets and scores the proposal against the golden record on every
 * matcher-input path. DRY RUN: nothing is committed, no card is published. Never part of keyless CI.
 */
export interface LiveEvalTarget {
  readonly targetKey: string;
  readonly countryIso2: string;
  readonly layer: WikiLayer;
  readonly nodeKey: string;
  readonly season: string;
}

export interface LiveEvalResult {
  readonly targetKey: string;
  readonly status: 'GATE_PASS' | 'GATE_FAIL' | 'AGENT_A_FAILED' | 'AGENT_B_FAILED' | 'NO_GOLDEN_NODE';
  readonly gateFailures: readonly string[];
  readonly validatorErrors: number;
  readonly compared: number;
  readonly agreeing: number;
  readonly disagreements: ReadonlyArray<{
    readonly path: string;
    readonly golden: unknown;
    readonly proposed: unknown;
  }>;
  readonly costUsd: number;
}

export async function evaluateLiveAgainstGolden(
  curator: DualPassCurator,
  plans: readonly GoldenPlan[],
  target: LiveEvalTarget,
  runId: string,
): Promise<LiveEvalResult> {
  const golden = plans
    .flatMap((p) => p.nodes)
    .find((n) => n.layer === target.layer && n.nodeKey === target.nodeKey);
  const base = {
    targetKey: target.targetKey,
    gateFailures: [],
    validatorErrors: 0,
    compared: 0,
    agreeing: 0,
    disagreements: [],
  };
  if (golden === undefined) return { ...base, status: 'NO_GOLDEN_NODE', costUsd: 0 };
  const node: NodeTarget = { ...target };
  const ids = {
    idempotencyKey: `eval-live:${runId}:${target.targetKey}`,
    callKey: `eval-live:${runId}:${target.targetKey}`,
  };
  const context = await curator.loadContext(node);
  const gathered = await curator.gather(target.targetKey, `eval-live:${runId}`);
  const a = await curator.extract('RTE-wiki.deep_extract', node, gathered, null, {
    idempotencyKey: `${ids.idempotencyKey}:a`,
    callKey: ids.callKey,
  });
  if (!a.ok) return { ...base, status: 'AGENT_A_FAILED', costUsd: a.costUsd };
  const validated = curator.validate(node, a.value, gathered, context);
  const proposed = validated.fields ?? a.value.fields;
  const disagreements: Array<{ path: string; golden: unknown; proposed: unknown }> = [];
  let compared = 0;
  for (const path of MATCHER_INPUT_PATHS[target.layer]) {
    const want = getPath(golden.fields, path);
    if (want === undefined) continue;
    compared += 1;
    const got = getPath(proposed, path);
    if (!sameValue(want, got)) disagreements.push({ path, golden: want, proposed: got ?? null });
  }
  const b =
    validated.fields === null
      ? undefined
      : await curator.verify(node, gathered, a.value, validated.fields, a.served.family, {
          idempotencyKey: `${ids.idempotencyKey}:b`,
          callKey: ids.callKey,
        });
  const cost = a.costUsd + (b?.costUsd ?? 0);
  const common = {
    targetKey: target.targetKey,
    validatorErrors: validated.errors.length,
    compared,
    agreeing: compared - disagreements.length,
    disagreements,
    costUsd: cost,
  };
  if (b !== undefined && !b.ok) return { ...common, status: 'AGENT_B_FAILED', gateFailures: [] };
  const gate = curator.gate(node, validated, a.value, b?.ok === true ? b.value : undefined);
  return { ...common, status: gate.pass ? 'GATE_PASS' : 'GATE_FAIL', gateFailures: gate.failures };
}
