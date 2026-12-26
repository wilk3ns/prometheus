import { createConnection } from 'node:net';
import { createReadStream } from 'node:fs';

export type ScanVerdict = 'CLEAN' | 'INFECTED';

/** Raised when clamd answers anything but `stream: OK` / `... FOUND`: the sandbox fails CLOSED and recycles. */
export class ScanFailure extends Error {
  override readonly name = 'ScanFailure';
}

const CHUNK = 64 * 1024;

/** clamd `zINSTREAM` over TCP: length-prefixed chunks, a zero-length terminator, one reply line. */
export async function scan(
  host: string,
  port: number,
  file: string,
  timeoutMs = 30_000,
): Promise<ScanVerdict> {
  return new Promise<ScanVerdict>((resolve, reject) => {
    const socket = createConnection({ host, port });
    const chunks: Buffer[] = [];
    const fail = (error: Error): void => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(timeoutMs, () => fail(new ScanFailure('clamd timed out')));
    socket.on('error', (e) => fail(new ScanFailure(`clamd unreachable: ${e.message}`)));
    socket.on('data', (d: Buffer) => chunks.push(d));
    socket.on('end', () => {
      const reply = Buffer.concat(chunks).toString('utf8').replace(/\0/g, '').trim();
      if (reply === 'stream: OK') resolve('CLEAN');
      else if (/^stream: .+ FOUND$/.test(reply)) resolve('INFECTED');
      else reject(new ScanFailure(`unexpected clamd reply: ${reply.slice(0, 80)}`));
    });
    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      const input = createReadStream(file, { highWaterMark: CHUNK });
      input.on('data', (data: string | Buffer) => {
        const part = typeof data === 'string' ? Buffer.from(data) : data;
        const size = Buffer.alloc(4);
        size.writeUInt32BE(part.length);
        socket.write(size);
        socket.write(part);
      });
      input.on('end', () => socket.write(Buffer.alloc(4)));
      input.on('error', (e) => fail(new ScanFailure(`read failed: ${e.message}`)));
    });
  });
}

/** clamd `zPING` -> `PONG`: the liveness of the scanner behind `/healthz` (a sandbox whose scanner is dead must not look healthy). */
export async function ping(host: string, port: number, timeoutMs = 3_000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host, port });
    const chunks: Buffer[] = [];
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.on('error', () => done(false));
    socket.on('data', (d: Buffer) => chunks.push(d));
    socket.on('end', () => done(Buffer.concat(chunks).toString('utf8').replace(/\0/g, '').trim() === 'PONG'));
    socket.on('connect', () => socket.write('zPING\0'));
  });
}

/** clamd `zVERSION`: the engine and the signature database it has loaded, as clamd words it (`ClamAV 1.5.5/28196/...`); `undefined` when it does not answer. The core judges the age. */
export async function engineVersion(
  host: string,
  port: number,
  timeoutMs = 3_000,
): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    const socket = createConnection({ host, port });
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (value: string | undefined): void => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(undefined));
    socket.on('error', () => done(undefined));
    socket.on('data', (d: Buffer) => {
      size += d.length;
      if (size > 256) done(undefined);
      else chunks.push(d);
    });
    socket.on('end', () => {
      const reply = Buffer.concat(chunks).toString('utf8').replace(/\0/g, '').trim();
      done(reply.startsWith('ClamAV ') ? reply : undefined);
    });
    socket.on('connect', () => socket.write('zVERSION\0'));
  });
}
