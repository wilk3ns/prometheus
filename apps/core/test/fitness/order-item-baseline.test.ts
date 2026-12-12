import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [HUMAN-2][FO-T6-4][architect ruling 1] every place that INSERTS a `commerce.order_item` freezes the material-change baseline
 * (`baselineColumnsIn`: the Wiki tuition, language and spec version plus the buyer's budget, all four or none). A new insert site that forgets
 * it would silently create items WF-02 can never compare (a P2 `MATERIAL_CHANGE_BASELINE_MISSING` per application), so the site list is a gate.
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}

/** The inserts of `commerce.order_item` whose statement (up to its `.execute()`) never calls `baselineColumnsIn`. */
export function unbaselinedItemInserts(source: string): number[] {
  const bad: number[] = [];
  const needle = /insertInto\('commerce\.order_item'\)/g;
  for (let m = needle.exec(source); m !== null; m = needle.exec(source)) {
    const end = source.indexOf('.execute()', m.index);
    const statement = source.slice(m.index, end === -1 ? undefined : end);
    if (!statement.includes('baselineColumnsIn(')) bad.push(source.slice(0, m.index).split('\n').length);
  }
  return bad;
}

describe('[ruling 1] every commerce.order_item insert freezes the baseline', () => {
  it('the three sites (checkout, swap, paid upgrade) all call baselineColumnsIn; no other insert site exists', () => {
    const sites = files(SRC).flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      const total = (text.match(/insertInto\('commerce\.order_item'\)/g) ?? []).length;
      return total === 0
        ? []
        : [
            {
              file: file.slice(SRC.length + 1).replaceAll('\\', '/'),
              total,
              bad: unbaselinedItemInserts(text),
            },
          ];
    });
    expect(sites.map((s) => [s.file, s.total, s.bad])).toEqual([
      ['modules/commerce/infra/kysely-order-store.ts', 1, []],
      ['modules/commerce/infra/kysely-swap-store.ts', 1, []],
      ['modules/commerce/infra/paid-commit.ts', 1, []],
    ]);
  });

  it('CONTROL: an insert that does not call baselineColumnsIn is reported', () => {
    const clean =
      "await trx.insertInto('commerce.order_item').values({ a: 1, ...(await baselineColumnsIn(trx, e, b)) }).execute();";
    const dirty = "await trx\n  .insertInto('commerce.order_item')\n  .values({ a: 1 })\n  .execute();";
    expect(unbaselinedItemInserts(clean)).toEqual([]);
    expect(unbaselinedItemInserts(dirty)).toEqual([2]);
  });
});
