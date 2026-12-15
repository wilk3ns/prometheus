// Records the landing's three price carts from a REAL apps/core into support/fixtures/price-quote.json (replayed by static-server.ts for
// the public build). Loopback only, never a deployed origin:
//   node --import tsx support/price-quote-record.ts http://127.0.0.1:<core port>
// Record against a core started with PRICING_CATALOG=OPTION_C_VAT_INCLUSIVE (the catalogue the founder mockup's figures show), so the
// mockup comparison sees the same numbers in the same slots.
import { writeFileSync } from 'node:fs';

const CARTS = ['T1,T2,T3', 'T2,T2,T3', 'T2,T2'] as const;

const origin = process.argv[2];
if (origin === undefined || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
  throw new Error('usage: price-quote-record.ts http://127.0.0.1:<port> (a loopback core only)');

const recorded: Record<string, unknown> = {};
for (const tiers of CARTS) {
  const response = await fetch(`${origin}/api/v1/public/price-quote?tiers=${tiers}`, {
    headers: { 'cf-connecting-ip': '198.51.100.7' },
  });
  if (!response.ok) throw new Error(`price-quote ${tiers}: ${String(response.status)}`);
  recorded[tiers] = await response.json();
}
writeFileSync(
  new URL('./fixtures/price-quote.json', import.meta.url),
  `${JSON.stringify(recorded, null, 2)}\n`,
);
console.log(`recorded ${CARTS.join(' | ')}`);
