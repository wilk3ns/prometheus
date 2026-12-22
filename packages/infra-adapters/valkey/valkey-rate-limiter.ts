import { Valkey } from 'iovalkey';
import { reportConnectionErrors, valkeyOptions } from './connection.js';
import type { RateLimitDecision, RateLimitPort } from '@prometheus/infra-ports';

/**
 * Fixed-window rate limiter on Valkey (ENG-01 §1: ephemeral, never authoritative). One atomic Lua call per hit:
 * INCR, set the window TTL on the first hit, return count + remaining TTL.
 */
const SCRIPT = [
  "local c = redis.call('INCR', KEYS[1])",
  "if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end",
  "local ttl = redis.call('TTL', KEYS[1])",
  "if ttl < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end",
  'return {c, ttl}',
].join('\n');

export class ValkeyRateLimiter implements RateLimitPort {
  private readonly client: Valkey;

  constructor(
    url: string,
    private readonly prefix = 'rl:',
    caPath?: string,
  ) {
    this.client = new Valkey(url, valkeyOptions(caPath));
    reportConnectionErrors(this.client, 'rate-limiter');
  }

  async hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitDecision> {
    if (!Number.isInteger(windowSeconds) || windowSeconds <= 0)
      throw new RangeError('windowSeconds must be > 0');
    const reply: unknown = await this.client.eval(SCRIPT, 1, `${this.prefix}${key}`, windowSeconds);
    if (!Array.isArray(reply) || typeof reply[0] !== 'number' || typeof reply[1] !== 'number') {
      throw new Error('unexpected rate limiter reply');
    }
    const count = reply[0];
    const ttl = reply[1];
    return { allowed: count <= limit, retryAfterSeconds: count <= limit ? 0 : Math.max(1, ttl) };
  }

  async peek(key: string, limit: number): Promise<RateLimitDecision> {
    const full = `${this.prefix}${key}`;
    const [count, ttl] = await Promise.all([this.client.get(full), this.client.ttl(full)]);
    const n = count === null ? 0 : Number(count);
    return { allowed: n <= limit, retryAfterSeconds: n <= limit ? 0 : Math.max(1, ttl) };
  }

  async startCooldown(key: string, ttlMs: number): Promise<boolean> {
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be > 0');
    const reply = await this.client.set(`${this.prefix}cd:${key}`, '1', 'PX', ttlMs, 'NX');
    return reply === 'OK';
  }

  async cooldownActive(key: string): Promise<boolean> {
    return (await this.client.exists(`${this.prefix}cd:${key}`)) === 1;
  }

  async endCooldown(key: string): Promise<void> {
    await this.client.del(`${this.prefix}cd:${key}`);
  }

  /** Readiness only: resolves when the server answers PONG, rejects otherwise. */
  async ping(): Promise<void> {
    const answer = await this.client.ping();
    if (answer !== 'PONG') throw new Error('valkey: unexpected answer to PING');
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}
