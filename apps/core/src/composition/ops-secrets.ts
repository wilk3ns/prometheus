import type { SecretsPort } from '@prometheus/infra-ports';
import { WeakSecretError } from './msg-secrets.js';

const CHAT_ID = /^-?[1-9]\d{4,15}$/;

/** The ops chat the alert bot pages: a Telegram chat id that is not a placeholder (zero, repeated digits). Fails the boot, never pages nowhere. */
export async function readOpsAlertChatId(secrets: SecretsPort): Promise<bigint> {
  const raw = (await secrets.getSecret('ops_alert_chat_id')).trim();
  if (!CHAT_ID.test(raw) || new Set(raw.replace('-', '')).size < 3)
    throw new WeakSecretError('ops_alert_chat_id', 'is not a Telegram chat id');
  return BigInt(raw);
}
