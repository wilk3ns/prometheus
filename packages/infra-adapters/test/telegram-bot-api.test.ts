import { describe, expect, it, vi } from 'vitest';
import { TelegramApiError } from '@prometheus/infra-ports/telegram';
import { TELEGRAM_ALLOWED_UPDATES, TelegramBotApi, type BotMethod } from '../telegram/index.js';
import { TelegramFake } from '../local/index.js';

const TOKEN = '123456789:AAHkq3Zr0pLw9xYvT2mNc8bUeF4dGhJ1sOa';

interface Call {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

function api(answer: (method: string) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const doFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === 'string' ? init.body : '{}';
    calls.push({ url, body: JSON.parse(body) as Record<string, unknown> });
    return Promise.resolve(answer(url.slice(url.lastIndexOf('/') + 1)));
  }) as unknown as typeof fetch;
  return { bot: new TelegramBotApi({ token: TOKEN, fetch: doFetch }), calls };
}
const ok = (result: unknown): Response => new Response(JSON.stringify({ ok: true, result }), { status: 200 });

/** [T6-M-A2][F-26] the production Telegram adapter: send-only, a closed method set, never a token in an error. */
describe('TelegramBotApi', () => {
  it('sendMessage posts to /bot<token>/sendMessage with a numeric chat id, no link preview, and returns the message id', async () => {
    const { bot, calls } = api(() => ok({ message_id: 77 }));
    expect(await bot.sendMessage(5150n, 'Salam')).toEqual({ messageId: 77 });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]?.url ?? '');
    expect(url.protocol).toBe('https:');
    expect(url.pathname).toBe(`/bot${TOKEN}/sendMessage`);
    expect(calls[0]?.body).toEqual({
      chat_id: 5150,
      text: 'Salam',
      link_preview_options: { is_disabled: true },
    });
  });

  it('an inline keyboard travels as callback_data, and a value over 64 bytes is refused before any request', async () => {
    const { bot, calls } = api(() => ok({ message_id: 1 }));
    await bot.sendMessage(1n, 'x', {
      inlineKeyboard: [[{ text: 'Mute', callbackData: 'mute:a:AAAAAAAAAAAAAAAAAAAAAA' }]],
    });
    expect(calls[0]?.body['reply_markup']).toEqual({
      inline_keyboard: [[{ text: 'Mute', callback_data: 'mute:a:AAAAAAAAAAAAAAAAAAAAAA' }]],
    });
    await expect(
      bot.sendMessage(1n, 'x', { inlineKeyboard: [[{ text: 'T', callbackData: 'x'.repeat(65) }]] }),
    ).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(1);
  });

  it('an empty message, a message over 4096 characters and a chat id beyond 2^53 are refused before any request', async () => {
    const { bot, calls } = api(() => ok({ message_id: 1 }));
    await expect(bot.sendMessage(1n, '')).rejects.toThrow(RangeError);
    await expect(bot.sendMessage(1n, 'x'.repeat(4097))).rejects.toThrow(RangeError);
    await expect(bot.sendMessage(2n ** 60n, 'x')).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });

  it('deleteMessage is best effort: a Telegram refusal and an outage are swallowed and counted, never thrown', async () => {
    const refused = api(() => new Response(JSON.stringify({ ok: false, error_code: 400 }), { status: 400 }));
    await expect(refused.bot.deleteMessage(1n, 5)).resolves.toBeUndefined();
    expect(refused.bot.deleteFailures).toBe(1);
    const down = new TelegramBotApi({
      token: TOKEN,
      fetch: () => Promise.reject(new Error('ECONNRESET')),
    });
    await expect(down.deleteMessage(1n, 5)).resolves.toBeUndefined();
    expect(down.deleteFailures).toBe(1);
    // CONTROL: a delete that succeeds counts nothing
    const fine = api(() => ok(true));
    await fine.bot.deleteMessage(1n, 5);
    expect(fine.bot.deleteFailures).toBe(0);
    expect(fine.calls[0]?.body).toEqual({ chat_id: 1, message_id: 5 });
  });

  it('sendMessage failures are typed, carry the HTTP status and the 429 retry-after, and never contain the token', async () => {
    const limited = api(
      () =>
        new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 7 } }), {
          status: 429,
        }),
    );
    const error = await limited.bot.sendMessage(1n, 'x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect((error as TelegramApiError).status).toBe(429);
    expect((error as TelegramApiError).retryAfterSeconds).toBe(7);
    const down = new TelegramBotApi({
      token: TOKEN,
      fetch: () => Promise.reject(new Error(`getaddrinfo ENOTFOUND host /bot${TOKEN}/sendMessage`)),
    });
    const outage = await down.sendMessage(1n, 'x').catch((e: unknown) => e);
    expect(outage).toBeInstanceOf(TelegramApiError);
    expect(String((outage as Error).message)).not.toContain(TOKEN);
    // an HTTP 200 whose envelope says ok:false is a failure too
    const lying = api(() => ok(undefined));
    await expect(lying.bot.sendMessage(1n, 'x')).rejects.toBeInstanceOf(TelegramApiError);
  });

  it('answerCallbackQuery and setWebhook send exactly their fields; the webhook is registered with the allowlist and the secret token', async () => {
    const { bot, calls } = api(() => ok(true));
    await bot.answerCallbackQuery('cb1');
    await bot.answerCallbackQuery('cb2', 'Done');
    await bot.setWebhook('https://core.example.test/api/v1/webhooks/telegram', 'secret-token_1');
    expect(calls.map((c) => c.body)).toEqual([
      { callback_query_id: 'cb1' },
      { callback_query_id: 'cb2', text: 'Done' },
      {
        url: 'https://core.example.test/api/v1/webhooks/telegram',
        secret_token: 'secret-token_1',
        allowed_updates: ['message', 'edited_message', 'callback_query'],
      },
    ]);
    expect([...TELEGRAM_ALLOWED_UPDATES]).toEqual(['message', 'edited_message', 'callback_query']);
  });

  it('getMe returns the bot username', async () => {
    const { bot } = api(() => ok({ username: 'PrometheusEduBot' }));
    expect(await bot.getMe()).toBe('PrometheusEduBot');
  });

  it('every call the adapter ever makes is one of the closed BotMethod set (a file download cannot be named)', async () => {
    const { bot, calls } = api((method) =>
      ok(method === 'getMe' ? { username: 'b' } : method === 'sendMessage' ? { message_id: 1 } : true),
    );
    await bot.sendMessage(1n, 'x');
    await bot.deleteMessage(1n, 1);
    await bot.answerCallbackQuery('c');
    await bot.setWebhook('https://x.example.test/', 's');
    await bot.getMe();
    const allowed: readonly BotMethod[] = [
      'sendMessage',
      'deleteMessage',
      'answerCallbackQuery',
      'setWebhook',
      'getMe',
    ];
    expect(calls.map((c) => c.url.slice(c.url.lastIndexOf('/') + 1)).sort()).toEqual([...allowed].sort());
    // @ts-expect-error CONTROL: a method outside the closed union does not compile (sendPhoto stands for every method that is not listed)
    const outside: BotMethod = 'sendPhoto';
    expect(allowed).not.toContain(outside);
  });
});

describe('[T6-M-A2][F-26] TelegramFake', () => {
  it('records messages with their keyboards, best-effort deletions and callback answers, with chat ids as decimal strings', async () => {
    const fake = new TelegramFake();
    const { messageId } = await fake.sendMessage(-100123n, 'hi', {
      inlineKeyboard: [[{ text: 'T', callbackData: 'a:b:c' }]],
    });
    await fake.deleteMessage(-100123n, 9);
    await fake.answerCallbackQuery('cb', 'ok');
    expect(fake.log()).toEqual({
      messages: [
        {
          messageId,
          chatId: '-100123',
          text: 'hi',
          inlineKeyboard: [[{ text: 'T', callbackData: 'a:b:c' }]],
        },
      ],
      deleted: [{ chatId: '-100123', messageId: 9 }],
      answers: [{ callbackQueryId: 'cb', text: 'ok' }],
    });
    fake.reset();
    expect(fake.log().messages).toEqual([]);
  });

  it('enforces the same limits as the real adapter and can fail on demand', async () => {
    const fake = new TelegramFake();
    await expect(fake.sendMessage(1n, 'x'.repeat(4097))).rejects.toThrow(RangeError);
    await expect(
      fake.sendMessage(1n, 'x', { inlineKeyboard: [[{ text: 'T', callbackData: 'x'.repeat(65) }]] }),
    ).rejects.toThrow(RangeError);
    fake.failNextSends(1);
    await expect(fake.sendMessage(1n, 'x')).rejects.toBeInstanceOf(TelegramApiError);
    await expect(fake.sendMessage(1n, 'x')).resolves.toBeDefined();
  });
});
