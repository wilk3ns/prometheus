import { createHash } from 'node:crypto';
import {
  docVlmPreview,
  renderSpecimenPage,
  type DocOutcome,
  type DocVlmItem,
  type EvalSubject,
} from '@prometheus/evals';
import type { BlobEraserPort } from '@prometheus/infra-ports';
import type { IdGen } from '@prometheus/kernel';
import { toRequirementCode, toSha256Hex, toUuid } from '../durable/durable-types.js';
import { documentObjectKey } from '../durable/keys.js';
import { REQUIREMENT_REGISTRY_VERSION, registryHandlingOf } from '../modules/requirements/index.js';
import {
  DocumentValidator,
  RouterDocVlm,
  sandboxDeclaredType,
  type DocVlmPort,
  type ValidateDeps,
  type ValidationStore,
} from '../modules/vault/index.js';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const done = (): Promise<void> => Promise.resolve();
const NO_OBJECTS: BlobEraserPort = {
  bucket: 'eval',
  deleteObject: () => Promise.resolve('ABSENT'),
  listKeys: () => Promise.resolve([]),
};
const unused = (port: string) => (): Promise<never> => Promise.reject(new Error(`the eval has no ${port}`));

/**
 * One document through the REAL validation run (WF-04, `DocumentValidator`), so that whether a page reaches a model is decided by the
 * product and not by the eval. Around it: a sandbox that measured the page as the production one does (the committed facts and preview of
 * the item) and hands the preview over for EVERY document it does not withhold, health pages included, and a store that remembers one
 * verdict. Nothing is persisted. `previewFor` is where the images come from (a failing control forces one).
 */
export const docVlmSubject = (
  ids: IdGen,
  previewFor: (item: DocVlmItem) => Buffer | null = docVlmPreview,
): EvalSubject<DocVlmItem, DocOutcome> => ({
  callInput: (item) => {
    const preview = previewFor(item);
    return {
      vars: {
        declared_class: sandboxDeclaredType(item.requirement_code, registryHandlingOf(item.requirement_code)),
        slot: item.requirement_code,
      },
      images:
        preview === null
          ? []
          : [{ mime: 'image/jpeg', base64: preview.toString('base64'), sha256: sha256(preview) }],
    };
  },
  async run(item, router) {
    const upload = renderSpecimenPage(item);
    const preview = previewFor(item);
    const documentId = toUuid(ids.next());
    const inputSha256 = toSha256Hex(sha256(upload));
    let read: DocOutcome['read'] = null;
    let verdict: DocOutcome['verdict'] | undefined;

    const model = new RouterDocVlm(router);
    const vlm: DocVlmPort = {
      read: async (args) => {
        const out = await model.read(args);
        if (out.kind === 'RESULT') read = out.result;
        return out;
      },
    };
    const store: ValidationStore = {
      begin: () =>
        Promise.resolve({
          documentId,
          slotGroupId: toUuid(ids.next()),
          documentType: toRequirementCode(item.requirement_code),
          mime: 'image/png',
          sizeBytes: upload.length,
          declaredSha256: inputSha256,
          quarantineKey: documentObjectKey('q', documentId),
          constraints:
            item.min_validity_months === undefined ? {} : { min_validity_months: item.min_validity_months },
          handling: registryHandlingOf(item.requirement_code),
          registryVersion: REQUIREMENT_REGISTRY_VERSION,
        }),
      recordCdr: () => Promise.resolve('RECORDED'),
      recordSandboxText: () => Promise.resolve(true),
      noteSandboxFailure: unused('sandbox failure'),
      findPrior: () => Promise.resolve(undefined),
      judgeFacts: () =>
        Promise.resolve({ dob: item.applicant.dob, fullNameLatin: item.applicant.full_name_latin }),
      parkExpiry: done,
      parkInstructionLanguage: done,
      recordMrzHmac: done,
      referralInput: () => Promise.resolve(undefined),
      meterDocument: () => Promise.resolve('OK'),
      finish: ({ verdict: v }) => {
        verdict = { status: v.status, reasons: v.status === 'VALIDATED' ? [] : v.reasons };
        return Promise.resolve({ applied: true, missing: false });
      },
      link: () => Promise.resolve({ readyApplicationIds: [] }),
      effectsPending: () => Promise.resolve(false),
      readyApplications: () => Promise.resolve([]),
      markEffectsDone: done,
    };
    const deps: ValidateDeps = {
      store,
      vlm,
      sandbox: { runJob: unused('sandbox') },
      blobs: {
        presignGet: ({ key }) => Promise.resolve(`eval:${key}`),
        presignPut: unused('object store'),
        head: unused('object store'),
      },
      fetchBytes: () => (preview === null ? unused('preview of this page')() : Promise.resolve(preview)),
      erasers: { quarantine: NO_OBJECTS, cleanVault: NO_OBJECTS, exports: NO_OBJECTS },
      referrals: { reconcile: unused('referral') },
      incidents: { raise: done, raiseIn: done, resolve: unused('ticket'), resolveIn: unused('ticket') },
      notices: { send: done },
      mrzPepper: `eval:${ids.next()}`,
      now: () => new Date(item.as_of),
      log: (event) => console.warn(JSON.stringify({ ...event, eval: 'doc-vlm', item: item.id })),
    };
    await new DocumentValidator(deps).run(
      { step: (_name, fn, ..._durable) => fn(), sleep: done },
      documentId,
      {
        run: () =>
          Promise.resolve({
            kind: 'OK',
            textPresent: false,
            facts: {
              inputSha256,
              outSha256: toSha256Hex(sha256(Buffer.from(`output:${item.id}`))),
              previewSha256: preview === null ? null : toSha256Hex(sha256(preview)),
              outMime: 'image/png',
              outSizeBytes: upload.length,
              padesPresent: false,
              pages: 1,
              framing: item.framing,
              previewScreen: item.preview_screen,
            },
          }),
      },
    );
    if (verdict === undefined) throw new Error(`${item.id}: the validation run ended without a verdict`);
    return { read, verdict };
  },
});
