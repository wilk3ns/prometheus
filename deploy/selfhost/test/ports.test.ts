import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type SelfhostError } from '../cli/errors.js';
import {
  assertPortsFree,
  createPortProbe,
  dockerPortOwner,
  probeLoopbackPort,
  windowsPortOwner,
} from '../cli/ports.js';
import { FakeDocker, when } from './support/fake-docker.js';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

function listen(host: string): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    servers.push(server);
    server.listen(0, host, () => {
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
}

const check = (port: number) => [{ port, purpose: 'the secure website port', flag: '--https-port' }];

describe('[T8 R2-M-5] a port this user may not bind is not a taken port', () => {
  const probe = (bind: string | undefined, answers: boolean, platform: NodeJS.Platform) =>
    createPortProbe({
      bindError: () => Promise.resolve(bind),
      answers: () => Promise.resolve(answers),
      platform,
    })(443);

  it('outside Windows EACCES is judged by a connection: silent is free, answering is taken', async () => {
    expect(await probe('EACCES', false, 'linux')).toBe(true);
    expect(await probe('EACCES', true, 'linux')).toBe(false);
  });

  it('control: every other bind error stays "taken", and so does EACCES on Windows (a reserved range)', async () => {
    expect(await probe('EADDRINUSE', false, 'linux')).toBe(false);
    expect(await probe('EACCES', false, 'win32')).toBe(false);
    expect(await probe(undefined, true, 'linux')).toBe(true);
  });
});

describe('[T8-P5c] a taken port is named, a port setting is offered, nothing is stopped (SELFHOST_PORT_IN_USE)', () => {
  it('control: a free port passes, and a port a real listener holds is reported as taken, whichever address it listens on', async () => {
    const loopback = await listen('127.0.0.1');
    const wildcard = await listen('0.0.0.0');
    const taken = (port: number): Promise<void> =>
      assertPortsFree(check(port), probeLoopbackPort, windowsPortOwner(), new Set());
    await expect(taken(loopback)).rejects.toMatchObject({ code: 'SELFHOST_PORT_IN_USE' });
    await expect(taken(wildcard)).rejects.toMatchObject({ code: 'SELFHOST_PORT_IN_USE' });
    for (const server of servers.splice(0)) server.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(taken(loopback)).resolves.toBeUndefined();
  });

  it('names the program, offers the setting for the port, and says nothing was stopped', async () => {
    let refusal: unknown;
    try {
      await assertPortsFree(
        check(443),
        () => Promise.resolve(false),
        () => Promise.resolve('the program "Skype"'),
        new Set(),
      );
    } catch (error) {
      refusal = error;
    }
    const error = refusal as SelfhostError;
    expect(error.code).toBe('SELFHOST_PORT_IN_USE');
    expect(error.status).toBe(3);
    expect(error.sentence).toBe(
      'Port 443 (the secure website port) is already used on this computer by the program "Skype".',
    );
    expect(error.nextStep).toContain('Nothing was stopped');
    expect(error.nextStep).toContain('pnpm selfhost:init --https-port 8443');
  });

  it('says so honestly when it cannot tell who holds the port', async () => {
    await expect(
      assertPortsFree(
        check(80),
        () => Promise.resolve(false),
        () => Promise.resolve(undefined),
        new Set(),
      ),
    ).rejects.toMatchObject({
      sentence: expect.stringContaining('could not tell by what') as string,
    });
  });

  it("control: the stack's own containers holding the port (a second `up`) are not a conflict", async () => {
    await expect(
      assertPortsFree(
        check(443),
        () => Promise.resolve(false),
        () => Promise.resolve('x'),
        new Set([443]),
      ),
    ).resolves.toBeUndefined();
  });

  it('a Docker container publishing the port is named by its container name', async () => {
    const docker = new FakeDocker([
      when(['ps'], {
        stdout: 'comfy-h3-webui|127.0.0.1:443->8443/tcp\nother|0.0.0.0:80->80/tcp, [::]:80->80/tcp\n',
      }),
    ]);
    expect(await dockerPortOwner(docker)(443)).toBe('the Docker container "comfy-h3-webui"');
    expect(await dockerPortOwner(docker)(80)).toBe('the Docker container "other"');
    expect(await dockerPortOwner(docker)(8080)).toBeUndefined();
  });
});
