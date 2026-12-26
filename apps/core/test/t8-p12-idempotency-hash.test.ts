import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { requestSha256Of } from '../src/modules/identity/http/middleware.js';

/** [T8-P12][ADR-S-T8-11] What makes two requests under one `Idempotency-Key` the same request. */
const POST = (raw: string, fields?: readonly string[]) =>
  requestSha256Of('POST', '/api/v1/orders', raw, fields);
const TOKEN = ['turnstile_token'];

describe('[T8-P12] the idempotency request hash', () => {
  it('a route without credential members hashes method, path and the raw bytes (pinned digest)', () => {
    const raw = '{ "b": 1,\n "turnstile_token": "x" }';
    expect(POST(raw)).toBe(createHash('sha256').update(`POST /api/v1/orders\n${raw}`).digest('hex'));
    expect(POST('{"a":1}')).toBe('5005cefc852efe6f482f3d2c5b8bb4a7791ff834d21dde70048f60902c880c1a');
    expect(POST('{"a":1}')).not.toBe(POST('{ "a":1}'));
  });

  it('a credential member is left out, whatever its value and whether present; any other difference still counts', () => {
    const base = POST('{"quote_id":"q","turnstile_token":"A"}', TOKEN);
    expect(POST('{"quote_id":"q","turnstile_token":"B"}', TOKEN)).toBe(base);
    expect(POST('{"quote_id":"q"}', TOKEN)).toBe(base);
    expect(POST('{"quote_id":"r","turnstile_token":"A"}', TOKEN)).not.toBe(base);
    // top level only
    expect(POST('{"quote_id":"q","x":{"turnstile_token":"A"}}', TOKEN)).not.toBe(
      POST('{"quote_id":"q","x":{"turnstile_token":"B"}}', TOKEN),
    );
  });

  it('a body that is not a JSON object is hashed raw', () => {
    for (const raw of ['', 'not json', '[{"turnstile_token":"A"}]', 'null', '"s"'])
      expect(POST(raw, TOKEN)).toBe(POST(raw));
  });
});
