// The SERVER_AUTHORITATIVE funnel events (`account_registered`, `intake_completed`, `match_shortlisted`, `order_paid`, ...) are appended by
// apps/core's ServerEventEmitter to the Valkey stream `telemetry:ingest`; the journeys run the core with its drain off
// (CORE_TELEMETRY_DRAIN_INTERVAL_MS=0), so they stay in the stream. This reads the most recent entries READ-ONLY (XREVRANGE; nothing is
// consumed, acknowledged or trimmed) and returns the event NAMES of one applicant, oldest first. No personal data is read into the test:
// the applicant id is the only filter, the names the only output.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const TELEMETRY_STREAM = 'telemetry:ingest';
/** the Valkey key the stream lives under: packages/infra-adapters/valkey/valkey-stream.ts prefixes every stream with `stream:` */
const STREAM_KEY = `stream:${TELEMETRY_STREAM}`;

export function serverEventsOf(applicantId: string, recent = 5000): string[] {
  const out = execFileSync(
    'docker',
    [
      'compose',
      '-f',
      'deploy/compose/compose.yaml',
      'exec',
      '-T',
      'valkey',
      'valkey-cli',
      'XREVRANGE',
      STREAM_KEY,
      '+',
      '-',
      'COUNT',
      String(recent),
    ],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  const names: string[] = [];
  for (const line of out.split('\n')) {
    if (!line.includes(applicantId) || !line.includes('SERVER_AUTHORITATIVE')) continue;
    try {
      const record = JSON.parse(line) as {
        event?: { applicantId?: string; name?: string; authority?: string };
      };
      if (record.event?.applicantId === applicantId && record.event.authority === 'SERVER_AUTHORITATIVE')
        names.push(record.event.name ?? '');
    } catch {
      // another field line of the entry
    }
  }
  return names.reverse();
}
