// The vendor side of a finished voice intake for the T7 M-B2 journey, exactly as `pnpm e2e:seed` sends it (scripts/edge/seed.ts ->
// tests/e2e/support/smoke-kit.ts `voiceIntake`): ElevenLabs' signed `post_call_transcription` webhook for the conversation the browser's
// local voice stand-in ran (core's voice-fake token -> its conversation id), straight to the scratch core on loopback. The local webhook
// secret is read by the shared smoke kit and never printed. Local profile and loopback only.
//   node --conditions=@prometheus/source --import tsx support/voice-post-call.ts <conversation token> [BACHELOR_ATTESTAT|MASTER_BACHELOR_DEGREE]
import { signPostCall } from '../../../packages/infra-adapters/elevenlabs/signature.ts';
import { conversationIdFor } from '../../../packages/infra-adapters/local/voice-fake.ts';
import { BASE, collected, secret, type Persona } from '../../e2e/support/smoke-kit.ts';

const [token, persona = 'BACHELOR_ATTESTAT'] = process.argv.slice(2);
if (token === undefined || !/^fake-token\.[0-9a-f]{32}$/.test(token))
  throw new Error('usage: voice-post-call.ts <fake-token.…> [persona] (core voice-fake tokens only)');
if (new URL(BASE).hostname !== '127.0.0.1') throw new Error(`loopback core only, not ${BASE}`);

const now = Math.floor(Date.now() / 1000);
const raw = JSON.stringify({
  type: 'post_call_transcription',
  event_timestamp: now,
  data: {
    conversation_id: conversationIdFor(token),
    status: 'done',
    metadata: { call_duration_secs: 212 },
    analysis: { data_collection_results: collected(persona as Persona) },
  },
});
const res = await fetch(`${BASE}/api/v1/webhooks/elevenlabs/post-call`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'elevenlabs-signature': signPostCall(secret('voice_webhook_hmac_secret'), raw, now),
  },
  body: raw,
});
if (res.status !== 200) throw new Error(`post-call answered ${String(res.status)}`);
console.log('post-call accepted');
