import type { InitState } from '../cli/init-state.js';

/** A proof script writes scratch people and an administrator with a software key: never into a deployment that serves real ones. Called before the first write. */
export function assertRehearsal(state: Pick<InitState, 'mode' | 'project'>): void {
  if (state.mode !== 'rehearsal')
    throw new Error(
      `This proof writes scratch data; ${state.project} is a ${state.mode} deployment. Nothing was changed.`,
    );
}
