import { Valkey } from 'iovalkey';
import { reportConnectionErrors, valkeyOptions } from './connection.js';
import type { CachePort } from '@prometheus/infra-ports';

/** Valkey-backed CachePort. Ephemeral by contract: callers must treat every read as a possible miss. */
export class ValkeyCacheAdapter implements CachePort {
  private readonly client: Valkey;

  constructor(url: string, caPath?: string) {
    this.client = new Valkey(url, valkeyOptions(caPath));
    reportConnectionErrors(this.client, 'cache');
  }

  async get(key: string): Promise<string | undefined> {
    const value = await this.client.get(key);
    return value ?? undefined;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new RangeError('ttlSeconds must be a positive integer (nothing in Valkey may live forever)');
    }
    await this.client.set(key, value, 'EX', ttlSeconds);
  }

  async delete(key: string): Promise<void> {
    await this.client.del(key);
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
