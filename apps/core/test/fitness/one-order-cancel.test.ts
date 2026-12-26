import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [T8 P13 F-2][ENG-T8 A1 H-6] Architecture fitness: ONE body cancels an order (`cancelOpenOrderIn`: credits, status, links and timers together). A second write of
 * `status = 'CANCELLED'` on `commerce.order` is how the zero-gross path once drifted from the close path.
 */
const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const OWNER = 'modules/commerce/infra/order-cancel.ts';

/** An UPDATE of `commerce.order` (query builder or SQL text) whose SET part writes CANCELLED. */
const CANCEL_WRITES: readonly RegExp[] = [
  /updateTable\(\s*['"]commerce\.order(?:\s+as\s+\w+)?['"]\s*\)(?:(?!\.where\(|\.execute\w*\()[\s\S])*?\bstatus:\s*[^,}]*['"]CANCELLED['"]/,
  /UPDATE\s+commerce\."?order"?\s(?:(?!\bWHERE\b)[\s\S])*?\bstatus\s*=\s*'CANCELLED'/i,
];
const cancels = (text: string): boolean => CANCEL_WRITES.some((r) => r.test(text));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('[T8 P13 F-2] one body cancels an order', () => {
  it('only order-cancel.ts writes CANCELLED on commerce.order', () => {
    const writers = sources(SRC)
      .filter((p) => cancels(readFileSync(p, 'utf8')))
      .map((p) => relative(SRC, p).split('\\').join('/'));
    expect(writers).toEqual([OWNER]);
  });

  it('FAILING CONTROL: the removed second body, and its SQL twin, are caught; a FAILED write and a read are not', () => {
    expect(
      cancels(`await trx
          .updateTable('commerce.order')
          .set({ status: 'CANCELLED', close_reason: 'OPS' })
          .where('id', '=', order.id)`),
    ).toBe(true);
    expect(
      cancels(`sql\`UPDATE commerce."order" SET closed_at = now(), status = 'CANCELLED' WHERE id = 1\``),
    ).toBe(true);
    expect(
      cancels(
        `trx.updateTable('commerce.order').set({ status: 'FAILED' }).where('status', 'in', ['CANCELLED'])`,
      ),
    ).toBe(false);
    expect(cancels(`UPDATE commerce."order" SET status = 'FAILED' WHERE status = 'CANCELLED'`)).toBe(false);
  });
});
