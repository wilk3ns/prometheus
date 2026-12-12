import { describe, expect, it } from 'vitest';
import { WikiHumanEditPayload } from '@prometheus/contracts';

/**
 * [T6-M-C2b][review C1 M-2] a HUMAN_EDIT citation URL must be one the URL parser accepts. The shape regex alone passed `https://a:b/x`, a port above 65535 and a bad
 * percent-escape in the host, and `new URL` threw on each: a request that could never end. The schema is shared by the ops-api (a 422 before a challenge is stored) and the
 * curator (REJECTED_INVALID / PAYLOAD_SCHEMA).
 */
const payload = (source_url: string) => ({
  request_id: '3f0c7a3e-3a54-4a52-9a55-1c9a8c2f7e11',
  kind: 'HUMAN_EDIT',
  layer: 'UNIVERSITY',
  node_key: 'pw',
  season: '2027-FALL',
  expected_version: 1,
  field_path: 'credit_card_accepted',
  value: true,
  source_url,
  verbatim_quote: 'Application fees may be paid by credit card.',
  lock: true,
  reason: 'official page changed',
});

describe('[T6-M-C2b][M-2] HUMAN_EDIT source_url', () => {
  it.each(['https://a:b/x', 'https://host:99999/x', 'https://exa%mple.pl/x'])(
    'refuses %s (the URL parser throws on it)',
    (url) => {
      expect(WikiHumanEditPayload.safeParse(payload(url)).success).toBe(false);
    },
  );

  it.each(['https://www.pw.edu.pl/admissions', 'https://pw.edu.pl/a?b=c#d', 'https://irk.pw.edu.pl:443/x'])(
    'CONTROL: accepts %s',
    (url) => {
      expect(WikiHumanEditPayload.safeParse(payload(url)).success).toBe(true);
    },
  );
});
