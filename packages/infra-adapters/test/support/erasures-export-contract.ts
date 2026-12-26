import { describe, expect, it } from 'vitest';
import type { ErasuresExportStorePort } from '@prometheus/infra-ports';

/** [ENG-T8 P17.3] what every store of the erasure exports does. `plant` puts something there that no export wrote. */
export function erasuresExportContract(
  vendor: string,
  open: () => Promise<{ store: ErasuresExportStorePort; plant: (name: string) => Promise<void> }>,
): void {
  describe(`[ENG-T8 P17.3][GDPR Art. 17] erasures export store contract: ${vendor}`, () => {
    const FIRST = 'erasures-20270110T030000Z.enc';
    const SECOND = 'erasures-20270111T030000Z.enc';
    const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
    const text = (held: Uint8Array): string => new TextDecoder().decode(held);

    it('an empty store lists nothing', async () => {
      expect(await (await open()).store.list()).toEqual([]);
    });

    it('lists the exports oldest first with the instant of their name, and nothing else that lies there', async () => {
      const { store, plant } = await open();
      await store.put(SECOND, bytes('two'));
      await store.put(FIRST, bytes('one'));
      for (const name of [
        'erasures-20270109T030000Z.enc.partial',
        'erasures-20271309T030000Z.enc',
        'erasures-notes.enc',
        'readme.txt',
      ])
        await plant(name);
      expect(await store.list()).toEqual([
        { name: FIRST, createdAt: '2027-01-10T03:00:00.000Z' },
        { name: SECOND, createdAt: '2027-01-11T03:00:00.000Z' },
      ]);
      expect(text(await store.get(FIRST))).toBe('one');
    });

    it('never replaces an export: the second put is refused by name and the first bytes stay', async () => {
      const { store } = await open();
      await store.put(FIRST, bytes('one'));
      await expect(store.put(FIRST, bytes('other'))).rejects.toMatchObject({
        code: 'ERASURES_EXPORT_EXISTS',
        exportName: FIRST,
      });
      expect(text(await store.get(FIRST))).toBe('one');
    });

    it('of two writers of one name exactly one succeeds', async () => {
      const { store } = await open();
      const results = await Promise.allSettled([
        store.put(FIRST, bytes('one')),
        store.put(FIRST, bytes('two')),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({
        code: 'ERASURES_EXPORT_EXISTS',
      });
      expect((await store.list()).map((e) => e.name)).toEqual([FIRST]);
    });

    it('writes and reads only names of an export', async () => {
      const { store } = await open();
      for (const name of ['../erasures-20270110T030000Z.enc', 'notes.txt', '']) {
        await expect(store.put(name, bytes('x')), name).rejects.toMatchObject({
          code: 'ERASURES_EXPORT_NAME_INVALID',
        });
        await expect(store.get(name), name).rejects.toMatchObject({ code: 'ERASURES_EXPORT_NAME_INVALID' });
      }
    });

    it('an export that is not there is an error, never an empty one', async () => {
      await expect((await open()).store.get(FIRST)).rejects.toThrow();
    });
  });
}
