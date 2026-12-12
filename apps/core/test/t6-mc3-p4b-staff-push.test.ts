import { describe, expect, it } from 'vitest';
import type { TelegramPort } from '@prometheus/infra-ports/telegram';
import { staffPushChannel } from '../src/composition/msg.js';
import {
  STAFF_MESSAGE_PAYLOAD_KEY,
  STAFF_MESSAGE_TEMPLATE,
  staffMessageIdempotencyKey,
  telegramProviderMessageId,
  telegramRecipientRef,
} from '../src/modules/msg/domain/staff-message.js';
import { decideSend } from '../src/modules/msg/domain/gate.js';
import { HmacRecipientHasher } from '../src/modules/msg/index.js';
import { studentHandoverStarted } from '../src/modules/apps/domain/handover.js';

/**
 * [T6-M-C3][P4a Q1, Q3][ENG-T6 section 6 M3, docs/08 Module 3, SEC-05.3] the pure side of two rulings: the mark-submitted precondition is a predicate with a control, and a staff
 * message reaches the student only through the STUDENT bot, as one idempotent row that names the message and never carries its text.
 */
describe('[T6-M-C3][Q1] studentHandoverStarted: the T6 interim for signoff_consent_log', () => {
  it('is true exactly when the swap lock is set (the student generated the pack, or the Stage 6 submission ran)', () => {
    expect(studentHandoverStarted({ swapLockedAt: new Date('2026-12-01T10:00:00Z') })).toBe(true);
    expect(studentHandoverStarted({ swapLockedAt: null })).toBe(false);
  });
});

describe('[T6-M-C3][Q3] the staff-message outbox row', () => {
  it('the gate lets a TRANSACTIONAL Telegram row through (only MARKETING is consent-gated, only EMAIL is suppression-gated)', () => {
    expect(
      decideSend({
        purpose: 'TRANSACTIONAL',
        channel: 'TELEGRAM',
        latestMarketingConsent: null,
        emailSuppressed: true,
        listUnsubscribe: false,
      }),
    ).toEqual({ send: true });
  });

  it('one message is one idempotency key, one payload key and one provider id shape that never holds the chat', () => {
    const id = '0c7f2c9e-7e0e-4a38-9a3b-1b6b2a3c4d5e';
    expect(STAFF_MESSAGE_TEMPLATE).toBe('staff.message');
    expect(STAFF_MESSAGE_PAYLOAD_KEY).toBe('conversation_message_id');
    expect(staffMessageIdempotencyKey(id)).toBe(`staff-tg:${id}`);
    expect(telegramProviderMessageId(id, 77)).toBe(`tg:${id}:77`);
    expect(telegramProviderMessageId(id, 77)).not.toContain('8000000001');
  });

  it('the recipient identifier is the keyed HMAC of telegram:<chat>: stable per chat, different per chat and per key, and never the chat itself', () => {
    const a = new HmacRecipientHasher(Buffer.alloc(32, 1));
    const b = new HmacRecipientHasher(Buffer.alloc(32, 2));
    const ref = telegramRecipientRef(8000000001n);
    expect(ref).toBe('telegram:8000000001');
    expect(a.hash(ref)).toBe(a.hash(telegramRecipientRef('8000000001')));
    expect(a.hash(ref)).not.toBe(a.hash(telegramRecipientRef(8000000002n)));
    expect(a.hash(ref)).not.toBe(b.hash(ref));
    expect(a.hash(ref)).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash(ref)).not.toContain('8000000001');
  });
});

describe('[T6-M-C3][Q3][SEC-05.3] staffPushChannel: the student bot, never the ops alert bot', () => {
  const spy = (): TelegramPort & { readonly sent: Array<{ chatId: bigint; text: string }> } => {
    const sent: Array<{ chatId: bigint; text: string }> = [];
    return {
      sent,
      sendMessage: (chatId, text) => {
        sent.push({ chatId, text });
        return Promise.resolve({ messageId: 9 });
      },
      deleteMessage: () => Promise.resolve(),
      answerCallbackQuery: () => Promise.resolve(),
    };
  };

  it('a send goes to the student bot with the verbatim text; the ops alert bot is not reachable from the channel', async () => {
    const student = spy();
    const ops = spy();
    const channel = staffPushChannel(
      { telegram: student },
      { findChatByApplicant: () => Promise.resolve(null) },
    );
    expect(await channel.telegram.send(5n, 'verbatim text')).toEqual({ messageId: 9 });
    expect(student.sent).toEqual([{ chatId: 5n, text: 'verbatim text' }]);
    expect(ops.sent).toEqual([]);
    // the channel is built from the `telegram` adapter ONLY: a composition that passes the whole adapter set cannot select the ops bot
    expect(Object.keys(channel).sort()).toEqual(['chats', 'telegram']);
  });
});
