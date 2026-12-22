import { Valkey } from 'iovalkey';
import { reportConnectionErrors, valkeyOptions } from './connection.js';
import type { CounterPort } from '@prometheus/infra-ports';

/** `INCRBY`, with the TTL set on the first increment only (one atomic call). */
const SCRIPT = [
  "local v = redis.call('INCRBY', KEYS[1], ARGV[1])",
  "if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end",
  'return v',
].join('\n');

export class ValkeyCounter implements CounterPort {
  private readonly client: Valkey;

  constructor(
    url: string,
    private readonly prefix = 'ctr:',
    caPath?: string,
  ) {
    this.client = new Valkey(url, valkeyOptions(caPath));
    reportConnectionErrors(this.client, 'counter');
  }

  async incrBy(key: string, delta: number, ttlSeconds: number): Promise<number> {
    if (!Number.isSafeInteger(delta) || delta < 0)
      throw new RangeError('delta must be a non-negative integer');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) throw new RangeError('ttlSeconds must be > 0');
    const reply: unknown = await this.client.eval(SCRIPT, 1, `${this.prefix}${key}`, delta, ttlSeconds);
    if (typeof reply !== 'number') throw new Error('unexpected counter reply');
    return reply;
  }

  async get(key: string): Promise<number> {
    const raw = await this.client.get(`${this.prefix}${key}`);
    return raw === null ? 0 : Number(raw);
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}
