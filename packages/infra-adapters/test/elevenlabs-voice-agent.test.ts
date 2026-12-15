import { afterEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsVoiceAgent, parseConversationFacts } from '../elevenlabs/index.js';
import { VoiceAgentFake, conversationIdFor } from '../local/index.js';

const CAPS = {
  maxSecondsByVariant: { FREE: 480, RETRY: 435, BONUS: 465 },
  llmAllowlist: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gpt-4.1-mini', 'gpt-4o-mini'],
  maxLlmTokens: 250,
} as const;
const AGENTS = {
  NO_AUDIO: { FREE: 'na-free', RETRY: 'na-retry', BONUS: 'na-bonus' },
  QA_AUDIO_30D: { FREE: 'qa-free', RETRY: 'qa-retry', BONUS: 'qa-bonus' },
} as const;

function agent(maxListPages?: number): ElevenLabsVoiceAgent {
  return new ElevenLabsVoiceAgent({
    apiKey: 'k',
    baseUrl: 'https://api.elevenlabs.io',
    agentIds: AGENTS,
    webhookSecret: 's',
    ...(maxListPages === undefined ? {} : { maxListPages }),
  });
}

type Handler = (url: URL) => { status: number; body: unknown };

function stubVendor(handler: Handler): URL[] {
  const calls: URL[] = [];
  vi.stubGlobal('fetch', (input: URL) => {
    calls.push(input);
    const { status, body } = handler(input);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('[T3-G6][HIGH-cycle2] correlation is read from the server-set field only', () => {
  it('never reads the client-settable SDK user_id, not even as a fallback', () => {
    expect(parseConversationFacts({ user_id: 'slot-forged', metadata: {} }).correlationId).toBeUndefined();
    expect(
      parseConversationFacts({ user_id: 'slot-forged', metadata: { participant_name: 'slot-real' } })
        .correlationId,
    ).toBe('slot-real');
    // an unknown audio state counts as present (fail closed for NO_AUDIO)
    expect(parseConversationFacts({ metadata: {} }).hasAudio).toBe(true);
  });

  it('the fake applies the same parser: a client user id never changes or supplies the correlation', async () => {
    const voice = new VoiceAgentFake('s');
    voice.setBehaviour({ honourClientUserId: true });
    const { conversationToken } = await voice.mintConversationToken({
      profile: 'NO_AUDIO',
      variant: 'FREE',
      correlationId: 'slot-real',
      dynamicVariables: {},
    });
    const id = voice.connect(conversationToken, 30, new Date(), { userId: 'slot-forged' });
    expect((await voice.getConversationFacts(id)).correlationId).toBe('slot-real');
    voice.setBehaviour({ honourClientUserId: true, dropCorrelation: true });
    const second = await voice.mintConversationToken({
      profile: 'NO_AUDIO',
      variant: 'FREE',
      correlationId: 'slot-two',
      dynamicVariables: {},
    });
    const dropped = voice.connect(second.conversationToken, 30, new Date(), { userId: 'slot-forged' });
    expect((await voice.getConversationFacts(dropped)).correlationId).toBeUndefined();
  });

  it('the fake can start a second conversation per token (multipleConversationsPerToken)', async () => {
    const voice = new VoiceAgentFake('s');
    voice.setBehaviour({ multipleConversationsPerToken: true });
    const { conversationToken } = await voice.mintConversationToken({
      profile: 'NO_AUDIO',
      variant: 'FREE',
      correlationId: 'slot-a',
      dynamicVariables: {},
    });
    const first = voice.connect(conversationToken, 30);
    const second = voice.connect(conversationToken, 40);
    expect(first).toBe(conversationIdFor(conversationToken));
    expect(second).not.toBe(first);
    expect((await voice.getConversationFacts(second)).correlationId).toBe('slot-a');
  });
});

describe('[T3-G6][MEDIUM-1-cycle2] fixed agent variants (FREE 480 s / RETRY 435 s / BONUS 465 s)', () => {
  // a compliant six-agent body (ENG-T4 Item 4): only the per-variant cap and the per-profile privacy differ
  const agentBody = (
    max: number,
    overrides: unknown = { conversation: { max_duration: false } },
    privacy: unknown = max === 0 ? {} : { record_voice: false },
  ) => ({
    conversation_config: {
      agent: { first_message: 'Hi', prompt: { prompt: 'p', llm: 'gpt-4o-mini', max_tokens: 250, tools: [] } },
      conversation: { max_duration_seconds: max },
      turn: { turn_timeout: 7 },
    },
    platform_settings: { overrides, privacy, call_limits: { bursting_enabled: false } },
  });
  const privacyOf = (id: string) =>
    id.startsWith('qa-') ? { record_voice: true, retention_days: 30 } : { record_voice: false };
  const byAgent: Record<string, number> = {
    'na-free': 480,
    'na-retry': 435,
    'na-bonus': 465,
    'qa-free': 480,
    'qa-retry': 435,
    'qa-bonus': 465,
  };

  it('verifies every profile x variant agent against its own cap', async () => {
    const calls = stubVendor((url) => ({
      status: 200,
      body: agentBody(
        byAgent[url.pathname.split('/').at(-1) ?? ''] ?? 0,
        undefined,
        privacyOf(url.pathname.split('/').at(-1) ?? ''),
      ),
    }));
    await agent().verifyServerSidePolicy(CAPS);
    expect(calls.map((u) => u.pathname.split('/').at(-1)).sort()).toEqual(Object.keys(byAgent).sort());
  });

  it('refuses a retry agent capped at the flat 480 s, a missing cap and enabled client overrides', async () => {
    stubVendor((url) => {
      const id = url.pathname.split('/').at(-1) ?? '';
      return {
        status: 200,
        body: agentBody(id === 'na-retry' ? 480 : (byAgent[id] ?? 0), undefined, privacyOf(id)),
      };
    });
    await expect(agent().verifyServerSidePolicy(CAPS)).rejects.toThrow(/NO_AUDIO\/RETRY .* <= 435 s/);
    stubVendor(() => ({ status: 200, body: { conversation_config: {} } }));
    await expect(agent().verifyServerSidePolicy(CAPS)).rejects.toThrow(/max duration/);
    stubVendor((url) => ({
      status: 200,
      body: agentBody(
        byAgent[url.pathname.split('/').at(-1) ?? ''] ?? 0,
        { agent: { first_message: true } },
        privacyOf(url.pathname.split('/').at(-1) ?? ''),
      ),
    }));
    await expect(agent().verifyServerSidePolicy(CAPS)).rejects.toThrow(/client overrides/);
  });

  it('mints with the agent of the requested variant (chosen server-side)', async () => {
    const calls = stubVendor(() => ({ status: 200, body: { token: 'tok' } }));
    await agent().mintConversationToken({
      profile: 'QA_AUDIO_30D',
      variant: 'BONUS',
      correlationId: 'slot-1',
      dynamicVariables: {},
    });
    expect(calls[0]?.searchParams.get('agent_id')).toBe('qa-bonus');
    expect(calls[0]?.searchParams.get('participant_name')).toBe('slot-1');
  });
});

describe('[T3-G6][MEDIUM-2-cycle2] conversation listing follows the cursor to the end of the window', () => {
  const window = { profile: 'NO_AUDIO' as const, startedAfter: new Date(0), startedBefore: new Date(60_000) };
  const ids = Array.from({ length: 150 }, (_, i) => `conv-${String(i).padStart(3, '0')}`);

  function pagedVendor(pages: ReadonlyArray<{ ids: string[]; more: boolean; next?: string }>): URL[] {
    return stubVendor((url) => {
      if (url.pathname === '/v1/convai/conversations') {
        if (url.searchParams.get('agent_id') !== 'na-free') {
          return { status: 200, body: { conversations: [], has_more: false } };
        }
        const cursor = url.searchParams.get('cursor');
        const page = pages[cursor === null ? 0 : Number(cursor.slice(1))];
        return {
          status: 200,
          body: {
            conversations: (page?.ids ?? []).map((conversation_id) => ({ conversation_id })),
            has_more: page?.more ?? false,
            next_cursor: page?.next,
          },
        };
      }
      const id = url.pathname.split('/').at(-1) ?? '';
      return {
        status: 200,
        body: { metadata: { participant_name: id === 'conv-130' ? 'slot-x' : `other-${id}` } },
      };
    });
  }

  it('returns more than 100 conversations across pages, resolving each correlation once', async () => {
    const calls = pagedVendor([
      { ids: ids.slice(0, 100), more: true, next: 'p1' },
      { ids: ids.slice(100), more: false },
    ]);
    const listed = await agent().listConversations(window);
    expect(listed).toHaveLength(150);
    expect(listed.find((c) => c.correlationId === 'slot-x')?.conversationId).toBe('conv-130');
    const lists = calls.filter((u) => u.pathname === '/v1/convai/conversations');
    // 2 pages of the FREE agent + 1 empty page each for the RETRY and BONUS agents of the profile
    expect(lists).toHaveLength(4);
    expect(lists.filter((u) => u.searchParams.get('cursor') === 'p1')).toHaveLength(1);
    expect(lists.every((u) => u.searchParams.get('page_size') === '100')).toBe(true);
    expect(calls.filter((u) => u.pathname.startsWith('/v1/convai/conversations/'))).toHaveLength(150);
  });

  it('fails (never returns a partial list) on a missing cursor or past the page bound', async () => {
    pagedVendor([{ ids: ids.slice(0, 100), more: true }]);
    await expect(agent().listConversations(window)).rejects.toThrow(/no usable cursor/);
    pagedVendor([
      { ids: ids.slice(0, 100), more: true, next: 'p1' },
      { ids: ids.slice(100), more: true, next: 'p2' },
      { ids: [], more: false },
    ]);
    await expect(agent(2).listConversations(window)).rejects.toThrow(/exceeds 2 pages/);
  });
});

describe('[T7-M-P][ADR-S-T7-24] voice region of the workspace', () => {
  it('derives GLOBAL / EU from the base URL and refuses any other host', async () => {
    const { voiceRegionOf } = await import('../elevenlabs/elevenlabs-voice-agent.js');
    expect(voiceRegionOf('https://api.elevenlabs.io')).toBe('GLOBAL');
    expect(voiceRegionOf('https://api.eu.residency.elevenlabs.io')).toBe('EU');
    expect(() => voiceRegionOf('https://api.us.residency.elevenlabs.io')).toThrow(/neither/);
    expect(() => voiceRegionOf('https://evil.example')).toThrow(/neither/);
  });
});
