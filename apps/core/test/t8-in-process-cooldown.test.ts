import { describe, expect, it } from 'vitest';
import { InProcessCooldown } from '../src/modules/commerce/index.js';

/** [ENG-T8 P17.1][M-5] the cooldown of a buyer after a lock miss, in the memory of the replica: 3 s, and never more than its 10,000 entries. */
const TTL = 3_000;

function world(maxEntries?: number) {
  let at = 1_000;
  const cooldown = new InProcessCooldown(() => at, ...(maxEntries === undefined ? [] : [maxEntries]));
  return { cooldown, wait: (ms: number) => void (at += ms) };
}
const active = async (c: InProcessCooldown, keys: readonly string[]): Promise<string[]> => {
  const on = await Promise.all(keys.map((k) => c.cooldownActive(k)));
  return keys.filter((_k, i) => on[i]);
};

describe('[ENG-T8 P17.1][M-5] InProcessCooldown', () => {
  it('runs for its time and no longer, starts once while it runs, and concerns nobody else', async () => {
    const { cooldown, wait } = world();
    expect(await cooldown.startCooldown('a', TTL)).toBe(true);
    wait(TTL - 1);
    expect(await cooldown.startCooldown('a', TTL)).toBe(false);
    expect(await active(cooldown, ['a', 'b'])).toEqual(['a']);
    wait(1);
    expect(await active(cooldown, ['a'])).toEqual([]);
    expect(await cooldown.startCooldown('a', TTL)).toBe(true);
  });

  it('is bounded: a full map forgets the oldest running one; what is over goes first', async () => {
    const { cooldown, wait } = world(3);
    for (const key of ['a', 'b', 'c']) await cooldown.startCooldown(key, TTL);
    await cooldown.startCooldown('d', TTL);
    expect(await active(cooldown, ['a', 'b', 'c', 'd'])).toEqual(['b', 'c', 'd']);
    wait(TTL);
    for (const key of ['e', 'f']) await cooldown.startCooldown(key, TTL);
    expect(await active(cooldown, ['b', 'c', 'd', 'e', 'f'])).toEqual(['e', 'f']);
  });

  it('a key that starts again is the youngest: the bound takes the others first', async () => {
    const { cooldown, wait } = world(2);
    await cooldown.startCooldown('a', TTL);
    wait(TTL - 1);
    await cooldown.startCooldown('b', TTL);
    wait(1);
    await cooldown.startCooldown('a', TTL);
    await cooldown.startCooldown('c', TTL);
    expect(await active(cooldown, ['a', 'b', 'c'])).toEqual(['a', 'c']);
  });
});
