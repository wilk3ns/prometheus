// T8 P6-4: the document pipeline of the RUNNING smoke stack, through the real edge and the real core: an infected file is refused, a clean one reaches `clean-vault`, a stopped scanner accepts nothing, the
// sandbox has no way out, and old signatures raise their ticket. Synthetic specimens only (the doc-sandbox test fixtures), never a real document. Run by `smoke.mjs` (phase `documents`).
import { createHash, randomUUID } from 'node:crypto';
import { request } from 'node:https';
import { eicarPdf, plainPdf } from '../../apps/doc-sandbox/test/support/fixtures.ts';

const APP = 'app.prometheusedu.localhost';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The presigned PUT, exactly as a browser makes it: the signed headers and the bytes, through the edge. */
function put(url, headers, bytes, ca) {
  const target = new URL(url);
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: target.port,
        servername: target.hostname,
        path: `${target.pathname}${target.search}`,
        method: 'PUT',
        ca,
        headers: { ...headers, host: target.host, 'content-length': bytes.length },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', (error) => resolve(error.code ?? error.message));
    req.end(bytes);
  });
}

/**
 * @param {{ https: Function, ca: Buffer, token: string, sql: (statement: string) => { code: number, out: string, err: string }, cleanObjects: () => string[], compose: (args: string[]) => { code: number, err: string },
 *   exec: (service: string, script: string) => string, check: (name: string, ok: boolean, detail?: string) => unknown }} ctx
 */
export async function documentsPhase(ctx) {
  const { https, ca, token, sql, cleanObjects, compose, exec, check } = ctx;
  const headers = { authorization: `Bearer ${token}` };
  const applicant = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
  // a synthetic student: the profile is completed by hand (the profile, order and checklist journeys have their own tests)
  const codes = ['TRANSCRIPT_OF_RECORDS', 'SCHOOL_CERTIFICATE', 'RECOMMENDATION_LETTER'];
  // an upload needs a slot that an application still collects; that application (order, programme) is not built here: `replica` lets this throwaway database hold it without them
  const prepared = sql(
    `set session_replication_role = replica;
     update identity.applicant set profile_completed_at = now(), status = 'INTAKE_IN_PROGRESS', dob = '2000-01-01', citizenship_country = 'AZ', residence_country = 'AZ' where id = '${applicant}';
     insert into apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status)
       values ('00000000-0000-4000-8000-000000000001', '${applicant}', gen_random_uuid(), gen_random_uuid(), 'smoke-programme', gen_random_uuid(), '2027-FALL', 'COLLECTING_DOCS');
     with slots as (insert into apps.slot_group (id, applicant_id, requirement_code)
       select gen_random_uuid(), '${applicant}', code from unnest(array['${codes.join("','")}']) as code returning id, requirement_code)
     insert into apps.checklist_item (id, application_id, slot_group_id, requirement_code, is_mandatory, phase)
       select gen_random_uuid(), '00000000-0000-4000-8000-000000000001', id, requirement_code, false, 'SUBMISSION' from slots
     returning slot_group_id`,
  );
  const slots = prepared.out.split('\n').filter((line) => /^[0-9a-f-]{36}$/.test(line));
  check(
    'documents: a synthetic student with three upload slots',
    slots.length === 3,
    prepared.err.slice(0, 300),
  );

  const view = async (id) =>
    JSON.parse((await https(APP, `/api/v1/documents/${id}`, { ca, headers })).body ?? '{}');
  const upload = async (slot, bytes) => {
    const opened = await https(APP, '/api/v1/documents/upload-url', {
      ca,
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ slot_group_id: slot, size_bytes: bytes.length, mime: 'application/pdf' }),
    });
    const body = JSON.parse(opened.body ?? '{}');
    if (opened.status !== 200 && opened.status !== 201)
      return {
        error: `upload-url ${String(opened.status ?? opened.error)} ${String(opened.body).slice(0, 200)}`,
      };
    const stored = await put(body.upload_url, body.headers, bytes, ca);
    if (stored !== 200) return { error: `PUT ${String(stored)}` };
    const confirmed = await https(APP, `/api/v1/documents/${body.document_id}/confirm`, {
      ca,
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ sha256: sha(bytes) }),
    });
    if (confirmed.status !== 202)
      return { error: `confirm ${String(confirmed.status)} ${String(confirmed.body).slice(0, 200)}` };
    return { id: body.document_id };
  };
  /** Waits until the document left PENDING / VALIDATING (or the time is up) and gives its view. */
  const settled = async (id, seconds) => {
    let last = await view(id);
    for (let i = 0; i < seconds / 2; i += 1) {
      if (!['PENDING', 'VALIDATING'].includes(last.validation_status)) break;
      await sleep(2000);
      last = await view(id);
    }
    return last;
  };

  const before = cleanObjects();
  const infected = await upload(slots[0], eicarPdf());
  const infectedView = infected.id === undefined ? infected : await settled(infected.id, 180);
  check(
    'documents: an EICAR upload is refused (REJECTED, INFECTED), with no download link and nothing new in clean-vault',
    infectedView.validation_status === 'REJECTED' &&
      infectedView.reason_codes.includes('INFECTED') &&
      infectedView.download_url === null &&
      cleanObjects().length === before.length,
    JSON.stringify(infectedView).slice(0, 300),
  );

  const clean = await upload(slots[1], plainPdf());
  const cleanView = clean.id === undefined ? clean : await settled(clean.id, 180);
  const added = cleanObjects().filter((name) => !before.includes(name));
  check(
    'control: a clean PDF through the same path reaches clean-vault',
    added.length > 0 && cleanView.validation_status !== 'REJECTED',
    `${String(cleanView.validation_status)} ${JSON.stringify(cleanView.reason_codes ?? cleanView.error)} new objects ${String(added.length)}`,
  );

  const held = cleanObjects().length;
  check('documents: the scanner stops', compose(['stop', 'clamd']).code === 0);
  // the slot and the bytes of the control above: a rehearsal judges with recorded answers, one per document type and content
  const unscanned = await upload(slots[1], plainPdf());
  const unscannedView = unscanned.id === undefined ? unscanned : await settled(unscanned.id, 60);
  check(
    'documents: with the scanner stopped nothing is accepted (not VALIDATED, no link, nothing new in clean-vault)',
    unscanned.id !== undefined &&
      !['VALIDATED', 'NEEDS_HUMAN_GLANCE'].includes(unscannedView.validation_status) &&
      unscannedView.download_url === null &&
      cleanObjects().length === held,
    JSON.stringify(unscannedView).slice(0, 300),
  );
  check(
    'documents: the scanner starts again and is healthy',
    compose(['up', '-d', '--wait', '--wait-timeout', '300', '--no-deps', 'clamd']).code === 0,
  );

  // T8 P6-7: the document that was left pending goes on by itself, with nobody re-sending anything
  const startedWaiting = Date.now();
  const resumed = unscanned.id === undefined ? unscanned : await settled(unscanned.id, 900);
  const late = cleanObjects().length - held;
  check(
    'documents: the pending document continues by itself once the scanner is back (it leaves PENDING/VALIDATING and reaches clean-vault)',
    !['PENDING', 'VALIDATING', 'REJECTED'].includes(resumed.validation_status) && late > 0,
    `${String(unscannedView.validation_status)} -> ${String(resumed.validation_status)} ${JSON.stringify(resumed.reason_codes ?? [])} after ${String(Math.round((Date.now() - startedWaiting) / 1000))}s, new objects ${String(late)}`,
  );

  // the sandbox parses hostile files: it has no route out and no resolver
  const outside = exec(
    'doc-sandbox',
    `node -e "const s=require('node:net').connect({host:'1.1.1.1',port:443,timeout:3000});const d=(r)=>{console.log(r);process.exit(0)};s.on('connect',()=>d('connected'));s.on('timeout',()=>d('timeout'));s.on('error',(e)=>d(e.code))"`,
  );
  const resolved = exec(
    'doc-sandbox',
    `node -e "require('node:dns').lookup('database.clamav.net',(e,a)=>console.log(e?e.code:a))"`,
  );
  check(
    'documents: the running sandbox reaches no outside address and resolves no outside name',
    ['ENETUNREACH', 'EHOSTUNREACH'].includes(outside) && ['EAI_AGAIN', 'ENOTFOUND'].includes(resolved),
    `${outside} ${resolved}`,
  );

  // the database baked into the pinned image is older than a week and the smoke's updater has no mirror: the P1 ticket
  let ticket = '';
  for (let i = 0; i < 45 && ticket === ''; i += 1) {
    ticket = sql(
      "select priority || ' ' || (summary_struct->>'ageDays') from ops.discrepancy_ticket where category = 'SCANNER_SIGNATURES_STALE'",
    ).out;
    if (ticket === '') await sleep(3000);
  }
  check(
    'documents: signatures older than 7 days raise the P1 ticket (the sweep of the running core)',
    /^P1 \d+/.test(ticket),
    ticket,
  );
}
