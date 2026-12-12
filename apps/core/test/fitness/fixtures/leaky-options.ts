import { durableWorkflow } from '../../../src/durable/dbos.js';
import type { DurableKey } from '../../../src/durable/durable-types.js';

/** The SDK is not imported (vendor confinement): the fitness test recognises the calls by their `DBOS.*` shape. */
declare const DBOS: {
  startWorkflow<A extends unknown[], R>(
    wf: (...args: A) => Promise<R>,
    options: { workflowID?: string },
  ): (...args: A) => Promise<unknown>;
  send(destinationID: string, message: 'x', topic?: string): Promise<void>;
};
declare const goodKey: DurableKey;

const wf = durableWorkflow('options-control', (marker: 'x') =>
  Promise.resolve(marker === 'x' ? ('Y' as const) : ('Z' as const)),
);

/**
 * Failing control of M-1: the three other spellings of a leaky `workflowID` (shorthand, spread, an options variable), and a `DBOS.send`
 * whose destination and topic are plain strings. A well-formed options object and a branded destination are not findings.
 * Exactly five findings.
 */
export async function blindSpots(n: number): Promise<void> {
  const workflowID = `wf:${n}:${Math.random()}`;
  await DBOS.startWorkflow(wf, { workflowID })('x');
  const spread = { workflowID: `wf:${n}` };
  await DBOS.startWorkflow(wf, { ...spread })('x');
  const options = { workflowID: `wf:${n}:b` };
  await DBOS.startWorkflow(wf, options)('x');
  await DBOS.startWorkflow(wf, { workflowID: goodKey })('x');
  await DBOS.send(`dest:${n}`, 'x', `topic:${n}`);
  await DBOS.send(goodKey, 'x');
}
