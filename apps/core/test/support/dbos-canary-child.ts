/**
 * Child process of m0-dbos-pii-canary.it.ts (reviewer H-4, TC-18 1.4): one family of REAL durable workflows on the real engine, driven
 * with in-memory port fakes whose data is the canary applicant (name, e-mail, GPA, passport number, MRZ, the TC-22 TQ4 expiry 2031-04-17).
 * The workflows must record none of it in `dbos_core`. argv: <family>; env CANARY = the applicant as JSON.
 *   wf02   three runs on one registration: eligible, ineligible (Scenario A) and ops-review (a layer missing)
 *   wf04p  WF-04 on a passport; wf04g WF-04 on a general (transcript) document whose sandbox text carries canary values
 *   wf07   WF-07 notices rendered for the canary's e-mail address
 *   wf11   WF-11 post-call workflow
 *   leaky  CONTROL: a workflow outside the funnel whose input, step output and error all carry canary data
 * Prints one JSON line `{ family, runs: [{ workflowId, outcome }] }`.
 */
import { randomUUID } from 'node:crypto';
import { DBOS } from '@dbos-inc/dbos-sdk';
import { launchCoreDurable, shutdownCoreDurable } from '../../src/durable/dbos.js';
import { toUuid, toVendorConversationId, type Uuid } from '../../src/durable/durable-types.js';
import { durableKey } from '../../src/durable/keys.js';
import {
  BlueprintResolver,
  NoticeSender,
  type NoticeOutbox,
  type BlueprintOutcome,
  type DurableIo,
} from '../../src/modules/apps/index.js';
import {
  blueprintWorkflowId,
  registerBlueprintWorkflow,
  registerNoticeWorkflow,
} from '../../src/modules/apps/infra/dbos-blueprint.js';
import { PostCallSteps } from '../../src/modules/intake/app/post-call.js';
import {
  postCallWorkflowId,
  registerPostCallWorkflow,
} from '../../src/modules/intake/infra/post-call-workflow.js';
import { documentWorkflowId, registerDocumentWorkflow } from '../../src/modules/vault/infra/dbos-validate.js';
import { build as buildWf02, FACTS, ITEM_1, PROFILE, REFS, sources } from './blueprint-fakes.js';
import { td3Lines } from './passport-fixtures.js';
import { build as buildWf04, sandboxOk, transcriptResult } from './wf04-fakes.js';
import type { CanaryApplicant } from '../../../../packages/db/test/dbos-canary.js';

const env = (n: string): string => {
  const v = process.env[n];
  if (v === undefined || v === '') throw new Error(`env ${n} missing`);
  return v;
};
const dbosUrl = `postgres://dbos_sys:${encodeURIComponent(env('DBOS_SYS_PASSWORD'))}@${env('PG_HOST')}:${env('PG_PORT')}/${env('PG_DATABASE')}?sslmode=disable`;
const canary = JSON.parse(env('CANARY')) as CanaryApplicant;
const family = process.argv[2];
const runs: Array<{
  workflowId: string;
  outcome: unknown;
  verdict?: unknown;
  events?: unknown;
  calls?: unknown;
  texts?: unknown;
}> = [];

const mrzDate = (iso: string): string => iso.slice(2).replaceAll('-', '');
const [given = '', surname = ''] = canary.fullName.toUpperCase().split(' ');

async function wf02(): Promise<void> {
  const facts = { ...FACTS, snapshot: { ...PROFILE, gpa_normalized_100: canary.gpa } };
  const worlds = new Map<string, ReturnType<typeof buildWf02>>();
  const eligible = buildWf02({ facts, rounds: [{ refs: REFS }] });
  const ineligible = buildWf02({
    facts,
    src: sources(REFS, { minGpa100: 95 }),
    enter: [{ kind: 'CHOICE_PENDING', itemId: ITEM_1 }],
  });
  const opsReview = buildWf02({ facts, rounds: [{ refs: [], missing: ['COUNTRY'] }] });
  const ids = { eligible: toUuid(randomUUID()), ineligible: toUuid(randomUUID()), ops: toUuid(randomUUID()) };
  worlds.set(ids.eligible, eligible);
  worlds.set(ids.ineligible, ineligible);
  worlds.set(ids.ops, opsReview);
  class Routing extends BlueprintResolver {
    override resolve(io: DurableIo, id: Uuid): Promise<BlueprintOutcome> {
      const world = worlds.get(id);
      if (world === undefined) throw new Error('unknown canary run');
      return world.resolver.resolve(io, id);
    }
  }
  const starter = registerBlueprintWorkflow(new Routing(eligible.deps), () => Promise.resolve(1));
  await launchCoreDurable(dbosUrl);
  for (const id of Object.values(ids)) {
    await starter.start(id);
    runs.push({
      workflowId: blueprintWorkflowId(id, 1),
      outcome: await DBOS.retrieveWorkflow<BlueprintOutcome>(blueprintWorkflowId(id, 1)).getResult(),
    });
  }
}

async function wf04(kind: 'passport' | 'general'): Promise<void> {
  const applicant = { dob: canary.dob, fullNameLatin: canary.fullName };
  const world =
    kind === 'passport'
      ? buildWf04({
          type: 'PASSPORT_BIO',
          applicant,
          sandbox: () => sandboxOk({ preview_framing: 'TD3_MRZ_BAND', pages: 1 }),
          vlm: {
            kind: 'RESULT',
            result: transcriptResult({
              doc_class: 'PASSPORT_BIO',
              mrz_lines: td3Lines({
                surname,
                given,
                documentNumber: canary.passport,
                dob: mrzDate(canary.dob),
                expiry: mrzDate(canary.passportExpiry),
              }),
              printed_name_latin: canary.fullName,
              expiry_date: canary.passportExpiry,
            }),
          },
        })
      : buildWf04({
          type: 'TRANSCRIPT_OF_RECORDS',
          applicant,
          sandbox: () =>
            sandboxOk({
              extracted_text: `${canary.fullName} ${canary.email} ${canary.phone} FIN ${canary.fin} GPA ${canary.gpa}`,
            }),
          vlm: {
            kind: 'RESULT',
            result: transcriptResult({ printed_name_latin: canary.fullName }),
          },
        });
  const port = registerDocumentWorkflow(world.validator, { sandboxConcurrency: 1 });
  await launchCoreDurable(dbosUrl);
  await port.prepare();
  const documentId = toUuid(randomUUID());
  await port.start(documentId);
  const workflowId = documentWorkflowId(documentId);
  const outcome = await DBOS.retrieveWorkflow<string>(workflowId).getResult();
  runs.push({
    workflowId,
    outcome,
    verdict: world.finished[0]?.verdict,
    events: world.events,
    calls: world.calls,
    texts: world.texts,
  });
}

async function wf07(): Promise<void> {
  const sent: string[] = [];
  const outbox: NoticeOutbox = {
    enqueue: (req) => {
      sent.push(req.recipient.email);
      return Promise.resolve('ENQUEUED');
    },
  };
  const recipient = { email: canary.email, language: 'en' as const };
  const sender = new NoticeSender(
    {
      checklistReady: () =>
        Promise.resolve({ applicantId: 'a-1', recipient, universityNames: [canary.fullName] }),
      scenarioA: () =>
        Promise.resolve({
          applicantId: 'a-1',
          recipient,
          universityName: 'Uni',
          reasons: ['GPA_BELOW_MIN'],
          choicePending: true,
        }),
      vaultPurge: () => Promise.resolve(null),
      application: () =>
        Promise.resolve({
          applicantId: 'a-1',
          recipient,
          universityName: 'Uni',
          portalUrl: 'https://portal.example.test/apply',
          portalCheckWanted: true,
          status: 'SUBMITTED',
          officialDeadlineAt: null,
          missingMandatory: 0,
        }),
      docIssue: () =>
        Promise.resolve({
          applicantId: 'a-1',
          recipient,
          documentType: 'PASSPORT_BIO',
          reasonCodes: ['PASSPORT_VALIDITY_TOO_SHORT'],
        }),
    },
    outbox,
    'https://app.example.test',
  );
  const port = registerNoticeWorkflow(sender, {
    raise: () => Promise.resolve(),
    raiseIn: () => Promise.resolve(),
    resolveIn: () => Promise.resolve(0),
    resolve: () => Promise.resolve(0),
  });
  await launchCoreDurable(dbosUrl);
  const app = toUuid(randomUUID());
  const requests = [
    { kind: 'CHECKLIST_READY', dedupeKey: durableKey('notice:blueprint', app), applicationIds: [app] },
    {
      kind: 'SCENARIO_A_GENERIC',
      dedupeKey: durableKey('notice:scenario-a', app),
      orderItemId: app,
      zeroCash: false,
    },
    { kind: 'DOC_ISSUE', dedupeKey: durableKey('notice:doc-issue', app), documentId: app },
  ] as const;
  for (const request of requests) {
    await port.send(request);
    runs.push({
      workflowId: request.dedupeKey,
      outcome: await DBOS.retrieveWorkflow<string>(request.dedupeKey).getResult(),
    });
  }
  runs.push({
    workflowId: 'mail',
    outcome: sent.every((to) => to === canary.email) ? sent.length : 'WRONG_RECIPIENT',
  });
}

async function wf11(): Promise<void> {
  let present = true;
  const steps = new PostCallSteps(
    {
      applyPostCall: () => Promise.resolve({ applied: true, profile: 'NO_AUDIO', chargedSeconds: 60 }),
      recordVendorAudio: () => Promise.resolve(),
    },
    {
      getConversationFacts: () =>
        Promise.resolve({
          found: present,
          hasAudio: false,
          llmCostUsd: 0.01,
          correlationId: undefined,
          durationSeconds: 60,
          terminal: true,
        }),
      deleteConversation: () => {
        present = false;
        return Promise.resolve();
      },
      listConversations: () => Promise.resolve([]),
    },
    {
      platform: () => Promise.resolve({ callCostUsd: 0.1, budgetBreached: false }),
      llm: () => Promise.resolve({ callCostUsd: 0.11, budgetBreached: false }),
    },
    () => undefined,
  );
  const port = registerPostCallWorkflow(steps);
  await launchCoreDurable(dbosUrl);
  const conversationId = toVendorConversationId(`conv_${randomUUID().replaceAll('-', '')}`);
  const started = await port.start({
    conversationId,
    slotId: randomUUID(),
    durationSeconds: 60,
    endedReason: 'OTHER',
    mode: 'VERIFIED',
  });
  runs.push({ workflowId: postCallWorkflowId(conversationId), outcome: (await started.result).applied });
}

/** CONTROL: outside the funnel on purpose (a bare engine call): the input, the step output and the thrown error all carry canary data. */
async function leaky(): Promise<void> {
  const leakyWf = DBOS.registerWorkflow(
    async (email: string): Promise<string> => {
      await DBOS.runStep(() => Promise.resolve({ gpa_normalized_100: canary.gpa }), { name: 'leaky-output' });
      await DBOS.runStep(() => Promise.reject(new Error(`failed for ${canary.fullName}`)), {
        name: 'leaky-throw',
      }).catch(() => undefined);
      return email.length > 0 ? 'LEAKED' : 'EMPTY';
    },
    { name: 'LeakyCanaryControl' },
  );
  await launchCoreDurable(dbosUrl);
  const workflowId = `leaky-canary:${randomUUID()}`;
  const handle = await DBOS.startWorkflow(leakyWf, { workflowID: workflowId })(canary.email);
  runs.push({ workflowId, outcome: await handle.getResult() });
}

if (family === 'wf02') await wf02();
else if (family === 'wf04p') await wf04('passport');
else if (family === 'wf04g') await wf04('general');
else if (family === 'wf07') await wf07();
else if (family === 'wf11') await wf11();
else if (family === 'leaky') await leaky();
else throw new Error(`unknown family ${String(family)}`);
await shutdownCoreDurable();
console.log(JSON.stringify({ family, runs }));
process.exit(0);
