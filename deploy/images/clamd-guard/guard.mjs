// clamd-guard (ADR-S-T8-06, T8 P6-4): the one way to clamd. The scanner has no switch for SHUTDOWN, RELOAD or SCAN, so this filter sits between the sandbox's network and clamd's own network and lets
// exactly three requests through: `zPING\0`, `zVERSION\0` and `zINSTREAM\0` with a chunk sum of at most 16 MiB. Anything else (another command, a second command on the connection, bytes after the end of
// the stream, an oversize chunk) RESETS the connection, and a request that is not one of the three never reaches clamd at all. No dependency: it runs on the pinned node image, mounted read-only.
import { createConnection, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

export const MAX_STREAM_BYTES = 16 * 1024 * 1024;
export const IDLE_TIMEOUT_MS = 30_000;
export const MAX_CONNECTIONS = 4;

const COMMANDS = ['zPING\0', 'zVERSION\0', 'zINSTREAM\0'].map((text) => Buffer.from(text));
const LONGEST_COMMAND = Math.max(...COMMANDS.map((command) => command.length));

/**
 * The request side of ONE connection, fed with whatever bytes arrive. `push` returns the bytes that may be forwarded, or a `violation` (then nothing of this call is forwarded). The command is held back
 * until it is complete and known, so a refused command leaves no byte at clamd.
 */
export function createRequestFilter(maxStreamBytes = MAX_STREAM_BYTES) {
  let pending = Buffer.alloc(0);
  let state = 'command';
  let chunkLeft = 0;
  let streamed = 0;

  return {
    push(data) {
      pending = Buffer.concat([pending, data]);
      const forward = [];
      const take = (length) => {
        forward.push(pending.subarray(0, length));
        pending = pending.subarray(length);
      };
      for (;;) {
        if (state === 'command') {
          const end = pending.indexOf(0);
          if (end === -1) {
            const possible = COMMANDS.some((c) => c.subarray(0, pending.length).equals(pending));
            return possible && pending.length <= LONGEST_COMMAND ? { forward: [] } : { violation: 'COMMAND' };
          }
          const command = COMMANDS.find((c) => c.equals(pending.subarray(0, end + 1)));
          if (command === undefined) return { violation: 'COMMAND' };
          state = command.equals(COMMANDS[2]) ? 'length' : 'done';
          take(command.length);
        } else if (state === 'length') {
          if (pending.length < 4) break;
          const size = pending.readUInt32BE(0);
          if (size === 0) state = 'done';
          else {
            streamed += size;
            if (streamed > maxStreamBytes) return { violation: 'OVERSIZE' };
            chunkLeft = size;
            state = 'chunk';
          }
          take(4);
        } else if (state === 'chunk') {
          if (pending.length === 0) break;
          const length = Math.min(chunkLeft, pending.length);
          chunkLeft -= length;
          take(length);
          if (chunkLeft === 0) state = 'length';
        } else {
          if (pending.length > 0) return { violation: 'TRAILING' };
          break;
        }
      }
      return { forward };
    },
  };
}

/** The filtering server. A connection to clamd is opened only once a whole, allowed command has arrived. */
export function createGuard({
  upstreamHost,
  upstreamPort,
  maxStreamBytes = MAX_STREAM_BYTES,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  maxConnections = MAX_CONNECTIONS,
  log = () => undefined,
}) {
  let open = 0;
  return createServer((client) => {
    let upstream;
    const reset = (reason) => {
      log(reason);
      upstream?.destroy();
      client.resetAndDestroy();
    };
    client.on('error', () => upstream?.destroy());
    if (open >= maxConnections) {
      reset('CONNECTION_LIMIT');
      return;
    }
    open += 1;
    client.on('close', () => {
      open -= 1;
      upstream?.destroy();
    });
    client.setTimeout(idleTimeoutMs, () => reset('IDLE'));
    const filter = createRequestFilter(maxStreamBytes);
    client.on('data', (data) => {
      const result = filter.push(data);
      if (result.violation !== undefined) {
        reset(result.violation);
        return;
      }
      if (result.forward.length === 0) return;
      if (upstream === undefined) {
        upstream = createConnection({ host: upstreamHost, port: upstreamPort });
        upstream.on('error', () => reset('UPSTREAM'));
        upstream.on('data', (reply) => client.write(reply));
        upstream.on('end', () => client.end());
      }
      // back-pressure: a fast client must not grow this process past its memory limit
      if (!upstream.write(Buffer.concat(result.forward))) {
        client.pause();
        upstream.once('drain', () => client.resume());
      }
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const listen = Number(process.env.GUARD_PORT ?? 3310);
  createGuard({
    upstreamHost: process.env.CLAMD_UPSTREAM_HOST ?? 'clamd',
    upstreamPort: Number(process.env.CLAMD_UPSTREAM_PORT ?? 3310),
    log: (reason) => console.log(JSON.stringify({ service: 'clamd-guard', event: 'RESET', reason })),
  }).listen(listen, '0.0.0.0', () =>
    console.log(JSON.stringify({ service: 'clamd-guard', event: 'LISTENING', port: listen })),
  );
  process.once('SIGTERM', () => process.exit(0));
}
