import { describe, expect, it } from 'vitest';
import { OPS_API_ENTRIES, closure, readSource } from '../support/import-closure.js';

/**
 * [ENG-T8 gate R5: R5-M1][migration 0043] The ops-api login may not INSERT into `msg.conversation_thread` and writes only its `last_message_at`; everything else goes through `msg.api_set_takeover`. The
 * Telegram store of the core writes threads too and is in a file the ops-api process loads (the barrel of the msg module exports it), but only the core constructs it. A line that appears here for the
 * first time is a writer the database refuses with a 42501 at run time.
 */
const WRITE =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+msg\.conversation_thread\b|(?:insertInto|updateTable|deleteFrom|mergeInto)\(\s*'msg\.conversation_thread/i;
const EXPORTED_CLASS = /^export class (\w+)/gm;

/** The files that write a thread and, for each, the classes of it that some loaded file constructs. */
export function threadWriters(files: ReadonlyMap<string, string>): Record<string, string[]> {
  const everything = [...files.values()].join('\n');
  return Object.fromEntries(
    [...files]
      .filter(([, source]) => WRITE.test(source))
      .map(([file, source]): [string, string[]] => [
        file,
        [...source.matchAll(EXPORTED_CLASS)]
          .map((m) => m[1] ?? '')
          .filter((name) => new RegExp(`\\bnew ${name}\\b`).test(everything)),
      ])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

describe('[R5-M1] who writes msg.conversation_thread in the ops-api process', () => {
  const files = closure(OPS_API_ENTRIES, readSource);

  it('only the staff message writes it directly (last_message_at); the Telegram store is loaded and never constructed', () => {
    expect(threadWriters(files)).toEqual({
      'modules/msg/infra/kysely-human-message.ts': ['KyselyHumanMessages'],
      'modules/msg/infra/kysely-telegram-store.ts': [],
    });
    const human = files.get('modules/msg/infra/kysely-human-message.ts') ?? '';
    expect(human.match(/UPDATE msg\.conversation_thread SET [^`]*/g)).toEqual([
      'UPDATE msg.conversation_thread SET last_message_at = now() WHERE id = ${row.id}::uuid',
    ]);
    expect(human).not.toMatch(/INSERT INTO msg\.conversation_thread/);
  });

  it('FAILING CONTROL: an ops-api that constructs the Telegram store, or a new adapter that writes a thread, is named', () => {
    const planted = new Map(files);
    planted.set(
      'composition/ops-api.ts',
      `${files.get('composition/ops-api.ts') ?? ''}\nnew KyselyTelegramStore(db, ids, consent); new NewRoute();`,
    );
    planted.set(
      'modules/msg/infra/new-route.ts',
      "export class NewRoute { mute(trx) { return trx.updateTable('msg.conversation_thread').set({}).execute(); } }",
    );
    expect(threadWriters(planted)).toMatchObject({
      'modules/msg/infra/kysely-telegram-store.ts': ['KyselyTelegramStore'],
      'modules/msg/infra/new-route.ts': ['NewRoute'],
    });
  });
});
