import { Valkey } from 'iovalkey';
import { reportConnectionErrors, valkeyOptions } from './connection.js';
import type { StreamEntry, StreamPort } from '@prometheus/infra-ports';

/** The Valkey Stream adapter (`XADD` / `XRANGE` / `XDEL` / `XLEN`). */
export class ValkeyStream implements StreamPort {
  private readonly client: Valkey;

  constructor(
    url: string,
    private readonly prefix = 'stream:',
    caPath?: string,
  ) {
    this.client = new Valkey(url, valkeyOptions(caPath));
    reportConnectionErrors(this.client, 'stream');
  }

  async append(stream: string, fields: Readonly<Record<string, string>>, maxLength: number): Promise<string> {
    if (!Number.isInteger(maxLength) || maxLength <= 0) throw new RangeError('maxLength must be > 0');
    const flat = Object.entries(fields).flat();
    const id = await this.client.xadd(`${this.prefix}${stream}`, 'MAXLEN', maxLength, '*', ...flat);
    if (id === null) throw new Error('XADD returned no id');
    return id;
  }

  async readOldest(stream: string, count: number): Promise<readonly StreamEntry[]> {
    const rows = await this.client.xrange(`${this.prefix}${stream}`, '-', '+', 'COUNT', count);
    return rows.map(([id, flat]) => {
      const fields: Record<string, string> = {};
      for (let i = 0; i + 1 < flat.length; i += 2) fields[flat[i] ?? ''] = flat[i + 1] ?? '';
      return { id, fields };
    });
  }

  async remove(stream: string, ids: readonly string[]): Promise<void> {
    if (ids.length > 0) await this.client.xdel(`${this.prefix}${stream}`, ...ids);
  }

  async length(stream: string): Promise<number> {
    return this.client.xlen(`${this.prefix}${stream}`);
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}
