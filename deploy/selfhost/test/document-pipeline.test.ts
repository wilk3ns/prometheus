// T8 P6-4: the guard in front of clamd, the job keypair, the settings migration and the signature age. Pure and loopback only; the containers are proven by the `*.docker.test.ts` files and the smoke.
import { createServer, createConnection, type AddressInfo, type Server } from 'node:net';
import { generateKeyPairSync, sign, verify, createPublicKey } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { parseClamdVersion, signatureAge } from '@prometheus/contracts';
import { freshSandboxJobKey, publicJwkOf } from '../../../apps/core/src/composition/prod-secret-set.js';
import { MAX_STREAM_BYTES, createGuard, createRequestFilter } from '../../images/clamd-guard/guard.mjs';
import { SANDBOX_ADDRESS, Settings, initSettings } from '../cli/settings.js';
import { SETTINGS_MIGRATIONS, applySettingsMigrations } from '../cli/settings-migrations.js';

const servers: Server[] = [];
const sockets: { destroy(): void }[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) server.close();
});

const listen = async (server: Server): Promise<number> => {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return (server.address() as AddressInfo).port;
};

/** A clamd that answers anything and records the bytes that reached it. */
async function fakeClamd(): Promise<{ port: number; received: Buffer[] }> {
  const received: Buffer[] = [];
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.on('data', (d: Buffer) => {
      received.push(d);
      if (d.includes(Buffer.from([0, 0, 0, 0])) || d.toString().startsWith('zPING')) socket.end('OK\0');
    });
  });
  return { port: await listen(server), received };
}

/** What the client gets back: the reply, or `reset` when the guard cut the connection. */
function exchange(port: number, bytes: Buffer): Promise<string> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    sockets.push(socket);
    const chunks: Buffer[] = [];
    socket.on('data', (d: Buffer) => chunks.push(d));
    socket.on('error', () => resolve('reset'));
    socket.on('close', () => resolve(chunks.length === 0 ? 'reset' : Buffer.concat(chunks).toString()));
    socket.on('connect', () => socket.write(bytes));
  });
}

const chunk = (size: number): Buffer => {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(size);
  return Buffer.concat([head, Buffer.alloc(size)]);
};
const instream = (...sizes: number[]): Buffer =>
  Buffer.concat([Buffer.from('zINSTREAM\0'), ...sizes.map(chunk), Buffer.alloc(4)]);

describe('[ENG-T8 ADR-07, P6-4] clamd-guard lets through PING, VERSION and INSTREAM only', () => {
  async function guard(): Promise<{ port: number; received: Buffer[] }> {
    const upstream = await fakeClamd();
    const server = createGuard({
      upstreamHost: '127.0.0.1',
      upstreamPort: upstream.port,
      log: () => undefined,
    });
    return { port: await listen(server), received: upstream.received };
  }

  it.each(['zSHUTDOWN\0', 'zRELOAD\0', 'zSCAN /etc/passwd\0', 'SHUTDOWN\n', 'zMULTISCAN /\0', 'zSTATS\0'])(
    '%j is reset and nothing of it reaches clamd',
    async (command) => {
      const g = await guard();
      expect(await exchange(g.port, Buffer.from(command))).toBe('reset');
      expect(g.received).toEqual([]);
    },
  );

  it('CONTROL: the same guard passes PING and a stream (so a reset above is the filter, not a dead guard)', async () => {
    const g = await guard();
    expect(await exchange(g.port, Buffer.from('zPING\0'))).toBe('OK\0');
    expect(await exchange(g.port, instream(10))).toBe('OK\0');
    expect(g.received.length).toBeGreaterThan(0);
  });

  it('a stream past 16 MiB is cut, a second command after the first is cut', () => {
    const filter = createRequestFilter(MAX_STREAM_BYTES);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(MAX_STREAM_BYTES + 1);
    expect(filter.push(Buffer.concat([Buffer.from('zINSTREAM\0'), head]))).toEqual({ violation: 'OVERSIZE' });
    expect(createRequestFilter(MAX_STREAM_BYTES).push(Buffer.from('zPING\0zSHUTDOWN\0'))).toEqual({
      violation: 'TRAILING',
    });
    // CONTROL: the limit itself is allowed
    const ok = createRequestFilter(4).push(instream(4));
    expect(ok).toHaveProperty('forward');
    expect(createRequestFilter(4).push(instream(3, 2))).toEqual({ violation: 'OVERSIZE' });
  });
});

describe('[ADR-003, P6-4] the sandbox gets the public half of the job key only', () => {
  const privateJwk = freshSandboxJobKey();

  it('the public JWK carries no private member and verifies what the private one signs', () => {
    const publicJwk = JSON.parse(publicJwkOf(privateJwk)) as Record<string, unknown>;
    expect(publicJwk).not.toHaveProperty('d');
    expect(publicJwk['kid']).toBe((JSON.parse(privateJwk) as { kid: string }).kid);
    const data = Buffer.from('job');
    const signature = sign('sha256', data, {
      key: JSON.parse(privateJwk) as object,
      format: 'jwk',
      dsaEncoding: 'ieee-p1363',
    } as never);
    const key = createPublicKey({ key: publicJwk, format: 'jwk' });
    expect(verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature)).toBe(true);
    // CONTROL: another pair does not verify it
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey;
    expect(verify('sha256', data, { key: other, dsaEncoding: 'ieee-p1363' }, signature)).toBe(false);
  });
});

describe('[T8-P6-4] settings migration 1: document checking on, once', () => {
  const old = (): Settings => new Settings([['DOCUMENT_CHECKING', 'disabled']]);

  it('a rehearsal file written by an earlier setup becomes enabled with the sandbox address, and says so', () => {
    const settings = old();
    const outcome = applySettingsMigrations(settings, 0, SETTINGS_MIGRATIONS, 'rehearsal');
    expect(settings.get('DOCUMENT_CHECKING')).toBe('enabled');
    expect(settings.get('SANDBOX_URL')).toBe(SANDBOX_ADDRESS);
    expect(outcome.version).toBe(1);
    expect(outcome.notes.join()).toContain('switch document checking off');
  });

  it('once recorded, a deliberate "disabled" stays; a live file is never touched', () => {
    const decided = old();
    expect(applySettingsMigrations(decided, 1, SETTINGS_MIGRATIONS, 'rehearsal').notes).toEqual([]);
    expect(decided.get('DOCUMENT_CHECKING')).toBe('disabled');
    const live = old();
    applySettingsMigrations(live, 0, SETTINGS_MIGRATIONS, 'live');
    expect(live.get('DOCUMENT_CHECKING')).toBe('disabled');
    expect(live.has('SANDBOX_URL')).toBe(false);
  });

  it('a fresh rehearsal is written enabled with the address; an existing "disabled" is left to the migration', () => {
    const request = { mode: 'rehearsal', edgeMode: 'localhost', domain: 'prometheusedu.localhost' } as const;
    const fresh = initSettings(undefined, request as never);
    expect([fresh.get('DOCUMENT_CHECKING'), fresh.get('SANDBOX_URL')]).toEqual(['enabled', SANDBOX_ADDRESS]);
    const kept = initSettings(old(), request as never);
    expect(kept.get('DOCUMENT_CHECKING')).toBe('disabled');
    expect(kept.get('SANDBOX_URL')).not.toBe(SANDBOX_ADDRESS);
  });
});

describe('[ADR-07, P6-4] signature age', () => {
  it('reads clamd VERSION and refuses anything else', () => {
    const database = parseClamdVersion('ClamAV 1.5.5/28196/Sun Nov 29 06:25:42 2026\0');
    expect(database).toEqual({ version: 28196, builtAt: new Date('2026-11-29T06:25:42Z') });
    for (const reply of ['ClamAV 1.5.5', '', 'PONG', 'ClamAV 1.5.5/1/yesterday'])
      expect(parseClamdVersion(reply), reply).toBeUndefined();
  });

  it('warns past 3 days, pages past 7', () => {
    const built = new Date('2026-12-01T00:00:00Z');
    const after = (days: number, extraMs = 0): string =>
      signatureAge(built, new Date(built.getTime() + days * 86_400_000 + extraMs)).level;
    expect([after(3), after(3, 1), after(7), after(7, 1)]).toEqual(['CURRENT', 'WARN', 'WARN', 'PAGE']);
  });
});
