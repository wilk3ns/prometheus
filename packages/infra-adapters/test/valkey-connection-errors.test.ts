import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { reportConnectionErrors } from '../valkey/connection.js';

describe('[R2 N-3] a Valkey client has an error listener', () => {
  it('without one an error is thrown by the emitter (control); with it each new code is logged once and no message', () => {
    const refused = Object.assign(new Error('redis://user:hunter2@valkey refused'), { code: 'ECONNREFUSED' });
    expect(() => new EventEmitter().emit('error', refused)).toThrow(/refused/);
    const client = new EventEmitter();
    const lines: string[] = [];
    reportConnectionErrors(client, 'cache', (line) => lines.push(line));
    client.emit('error', refused);
    client.emit('error', refused);
    expect(lines).toEqual([
      JSON.stringify({ event: 'VALKEY_CONNECTION_ERROR', adapter: 'cache', code: 'ECONNREFUSED' }),
    ]);
  });
});
