import { randomBytes, randomInt } from 'node:crypto';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { assertBotToken, assertMsgKey, isMsgKeyName } from '../../src/composition/msg-secrets.js';
import { WeakSecretError } from '../../src/composition/weak-secret.js';

const botToken = (): string =>
  `${randomInt(100_000_000, 999_999_999)}:${randomBytes(26).toString('base64url')}`;

const strong = {
  msg_recipient_hmac_key: () => randomBytes(32).toString('base64url'),
  msg_recipient_seal_key_1: () => randomBytes(32).toString('hex'),
  unsubscribe_token_key: () => randomBytes(32).toString('base64url'),
  reminder_mute_key: () => randomBytes(32).toString('base64url'),
  compliance_digest_key: () => randomBytes(32).toString('base64url'),
  resend_webhook_secret: () => `whsec_${randomBytes(24).toString('base64')}`,
  telegram_webhook_secret: () => randomBytes(32).toString('base64url'),
  telegram_callback_hmac_key: () => randomBytes(32).toString('base64url'),
  telegram_bot_token: botToken,
  ops_alert_bot_token: botToken,
  ops_alert_chat_id: () => `-100${randomInt(1_000_000_000, 9_999_999_999)}`,
} as const;
export type MsgSecretName = keyof typeof strong;

/** Random material spells a placeholder word about once in 400,000 keys; the fixture draws again, as `selfhost:init` does, so no test depends on that chance. */
function accepted(name: string, make: () => string): string {
  for (;;) {
    const value = make();
    try {
      if (isMsgKeyName(name)) assertMsgKey(name, value);
      else if (name.endsWith('_bot_token')) assertBotToken(name, value);
      return value;
    } catch (error) {
      if (!(error instanceof WeakSecretError)) throw error;
    }
  }
}

/** A SecretsPort holding the msg secrets (and the compliance digest key), with `over` replacing some of them. */
export const msgSecretsWith = (over: Partial<Record<MsgSecretName, string>> = {}): SecretsPort => {
  const values: Record<string, string> = Object.fromEntries(
    Object.entries(strong).map(([name, make]) => [name, accepted(name, make)]),
  );
  Object.assign(values, over);
  return {
    getSecret: (name) => {
      const value = values[name];
      return value === undefined ? Promise.reject(new SecretNotFoundError(name)) : Promise.resolve(value);
    },
  };
};
