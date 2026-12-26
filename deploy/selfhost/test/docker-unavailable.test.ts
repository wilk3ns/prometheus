import { describe, expect, it } from 'vitest';
import { assertDockerUsable } from '../cli/docker.js';
import { SelfhostError } from '../cli/errors.js';
import { runDown } from '../cli/down.js';
import { runInit } from '../cli/init.js';
import { pathsFor } from '../cli/layout.js';
import { runStatus } from '../cli/status.js';
import { runUp } from '../cli/up.js';
import { FakeDocker, when } from './support/fake-docker.js';

const refusal = async (run: Promise<unknown>): Promise<SelfhostError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};

describe('[T8-P5c] missing or stopped Docker is DOCKER_UNAVAILABLE, in words, before anything else is touched', () => {
  it('the docker command is not installed (exit 127)', async () => {
    const error = await refusal(assertDockerUsable(new FakeDocker([when(['info'], { code: 127 })])));
    expect(error.code).toBe('DOCKER_UNAVAILABLE');
    expect(error.status).toBe(3);
    expect(error.sentence).toContain('was not found');
    expect(error.nextStep).toContain('Install Docker Desktop');
  });

  it('Docker Desktop is installed but not running', async () => {
    const error = await refusal(
      assertDockerUsable(new FakeDocker([when(['info'], { code: 1, stderr: 'error during connect' })])),
    );
    expect(error.sentence).toBe('Docker Desktop is installed but is not running.');
    expect(error.nextStep).toContain('Start Docker Desktop');
  });

  it('control: with Docker running it passes', async () => {
    await expect(
      assertDockerUsable(new FakeDocker([when(['info'], { stdout: '29.10.1\n' })])),
    ).resolves.toBeUndefined();
  });

  it('control: init, up, down and status each stop at the first docker call and make no other call (nothing half-done, nothing created)', async () => {
    const paths = pathsFor('prometheus-probe-p5c-unit', 'C:/nonexistent-selfhost');
    const say = (): void => undefined;
    const project = 'prometheus-probe-p5c-unit';
    const gone = (): FakeDocker => new FakeDocker([when(['info'], { code: 1 })]);
    const calls: FakeDocker[] = [];
    const attempt = async (run: (docker: FakeDocker) => Promise<unknown>): Promise<void> => {
      const docker = gone();
      calls.push(docker);
      expect((await refusal(run(docker))).code).toBe('DOCKER_UNAVAILABLE');
    };
    await attempt((docker) => runInit({ docker, project, paths, say }, {}));
    await attempt((docker) =>
      runUp(
        {
          docker,
          project,
          paths,
          say,
          probePort: () => Promise.resolve(true),
          portOwner: () => Promise.resolve(undefined),
        },
        { build: false, acceptLowMemory: false, waitTimeoutSeconds: 1 },
      ),
    );
    await attempt((docker) =>
      runDown(
        { docker, project, paths, say },
        { purgeData: false, confirm: undefined, exportErasures: () => Promise.resolve() },
      ),
    );
    await attempt((docker) => runStatus({ docker, project, paths, say }));
    for (const docker of calls) expect(docker.calls.map((c) => c.args[0])).toEqual(['info']);
  });
});
