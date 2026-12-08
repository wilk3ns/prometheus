import { describe, expect, it } from 'vitest';
import { WeakSecretError } from '../src/composition/msg-secrets.js';
import { readOpsAlertChatId } from '../src/composition/ops-secrets.js';
import { msgSecretsWith } from './support/msg-secrets.js';

/** [T6-M-A2][F5] the ops chat the alert bot writes to is validated at the boot (moved out of the msg secrets by architect F5). */
describe('[T6-M-A2][F5] readOpsAlertChatId', () => {
  it('CONTROL: a supergroup chat id is accepted as a negative bigint', async () => {
    expect((await readOpsAlertChatId(msgSecretsWith())) < 0n).toBe(true);
  });

  it.each([
    ['non-numeric', 'ops-room'],
    ['zero', '0'],
    ['repeated digits', '-1111111111111'],
  ])('%s ops chat id is refused, naming the secret', async (_label, value) => {
    const error = await readOpsAlertChatId(msgSecretsWith({ ops_alert_chat_id: value })).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WeakSecretError);
    expect((error as Error).message).toMatch(/^ops_alert_chat_id: .*not a Telegram chat id/);
  });
});
