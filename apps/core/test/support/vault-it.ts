import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { expect } from 'vitest';
import { ART9_CONSENT_COPY_KEY } from '@prometheus/contracts';
import { copySha256 } from '@prometheus/copy';
import { sha } from './scripted-sandbox.js';
import { waitFor } from './blueprint-it.js';
import { call, type Harness, type Session } from './core-it.js';

/** The explicit Art. 9 consent a health slot's upload-url request carries (the verbatim COPY-U1 text's hash, recomputed from the registry). */
export const art9Consent = (locale: 'az' | 'ru' | 'en' = 'en') => ({
  copy_key: ART9_CONSENT_COPY_KEY,
  copy_sha256: copySha256(locale, ART9_CONSENT_COPY_KEY),
  locale,
});

export const FINAL = ['VALIDATED', 'REJECTED', 'NEEDS_HUMAN_GLANCE'];

/** The applicant-facing document routes and the checklist rows an IT of the vault needs (shared by the WF-04 durability and canary ITs). */
export function vaultIt(harness: () => Harness) {
  const h = harness;
  const db = () => h().runtime.db;

  const api = (s: Session, method: string, path: string, body?: unknown, idem = method === 'POST') =>
    call(h(), method, `/api/v1${path}`, {
      token: s.accessToken,
      ...(body === undefined ? {} : { body }),
      ...(idem ? { idem: true } : {}),
    });

  /** A slot group of `code` with a NON-mandatory checklist item on `appId` (so it never decides readiness unless asked). */
  async function addSlot(
    applicantId: string,
    appId: string,
    code: string,
    mandatory = false,
    phase = 'SUBMISSION',
  ): Promise<string> {
    const made = await sql<{
      id: string;
    }>`INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES (${randomUUID()}::uuid, ${applicantId}::uuid, ${code})
              ON CONFLICT (applicant_id, requirement_code) DO UPDATE SET updated_at = now() RETURNING id`.execute(
      db(),
    );
    const id = made.rows[0]?.id ?? '';
    await sql`INSERT INTO apps.checklist_item (id, application_id, slot_group_id, requirement_code, is_mandatory, phase)
              VALUES (${randomUUID()}::uuid, ${appId}::uuid, ${id}::uuid, ${code}, ${mandatory}, ${phase})
              ON CONFLICT (application_id, requirement_code) DO NOTHING`.execute(db());
    return id;
  }

  /** The slot group an applicant holds for a requirement code. */
  const slotOf = async (applicantId: string, code: string): Promise<string> =>
    (
      await db()
        .selectFrom('apps.slot_group')
        .select('id')
        .where('applicant_id', '=', applicantId)
        .where('requirement_code', '=', code)
        .executeTakeFirstOrThrow()
    ).id;

  /** `health`: the slot is a health slot (GDPR Art. 9), so the request carries the consent it is refused without. */
  async function upload(
    s: Session,
    slotId: string,
    bytes = Buffer.from(`doc-${randomUUID()}`),
    opts: { readonly health?: boolean } = {},
  ) {
    const r = await api(s, 'POST', '/documents/upload-url', {
      slot_group_id: slotId,
      size_bytes: bytes.length,
      mime: 'application/pdf',
      ...(opts.health === true ? { art9_consent: art9Consent() } : {}),
    });
    if (r.status !== 201) throw new Error(`upload-url answered ${r.status}: ${JSON.stringify(r.body)}`);
    const put = await fetch(String(r.body['upload_url']), {
      method: 'PUT',
      headers: r.body['headers'] as Record<string, string>,
      body: new Uint8Array(bytes),
    });
    expect(put.status).toBe(200);
    return { id: String(r.body['document_id']), sha: sha(bytes) };
  }
  const confirm = (s: Session, d: { id: string; sha: string }) =>
    api(s, 'POST', `/documents/${d.id}/confirm`, { sha256: d.sha });
  async function settled(s: Session, id: string, timeoutMs = 90_000): Promise<Record<string, unknown>> {
    return waitFor(
      `document ${id} final`,
      async () => {
        const r = await api(s, 'GET', `/documents/${id}`);
        return FINAL.includes(String(r.body['validation_status'])) ? r.body : undefined;
      },
      timeoutMs,
    );
  }

  return { api, addSlot, slotOf, upload, confirm, settled };
}
