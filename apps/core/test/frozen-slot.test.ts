import { ApiError } from '@prometheus/contracts';
import { describe, expect, it } from 'vitest';
import { isLinkable, isSlotGroupFrozen } from '../src/modules/apps/domain/linkability.js';
import { art9Consent } from './support/vault-it.js';
import { DocumentService, type DocumentStore } from '../src/modules/vault/app/document-service.js';

const app = (status: string, locked = false) => ({ status, swap_locked_at: locked ? new Date() : null });

describe('[T6-G3][6.4] frozen slot group (409 STATE_CONFLICT)', () => {
  it('isLinkable: only COLLECTING_DOCS / READY_TO_SUBMIT and not swap-locked; a group bound to nothing is frozen', () => {
    expect(isLinkable(app('COLLECTING_DOCS'))).toBe(true);
    expect(isLinkable(app('READY_TO_SUBMIT'))).toBe(true);
    expect(isLinkable(app('SUBMITTED'))).toBe(false);
    expect(isLinkable(app('COLLECTING_DOCS', true))).toBe(false);
    expect(isSlotGroupFrozen([])).toBe(true);
    expect(isSlotGroupFrozen([app('SUBMITTED'), app('COLLECTING_DOCS', true)])).toBe(true);
    // control: one linkable application keeps the group open
    expect(isSlotGroupFrozen([app('SUBMITTED'), app('READY_TO_SUBMIT')])).toBe(false);
  });

  function service(
    frozen: boolean,
    profile: { requirementCode: string; phases: string[] } = { requirementCode: 'X', phases: ['SUBMISSION'] },
  ): { svc: DocumentService; calls: string[] } {
    const calls: string[] = [];
    const store: DocumentStore = {
      createUpload: () => (
        calls.push('createUpload'),
        Promise.resolve({ documentType: 'X', quarantineKey: 'doc/x/q' })
      ),
      find: () =>
        Promise.resolve({
          id: 'd',
          applicantId: 'a',
          slotGroupId: 'g',
          documentType: 'X',
          status: 'PENDING',
          mime: 'application/pdf',
          sizeBytes: 1,
          quarantineKey: 'doc/x/q',
          cleanKey: null,
          sha256: null,
          outSha256: null,
          padesPresent: false,
          reasonCodes: [],
        }),
      isSlotFrozen: () => Promise.resolve(frozen),
      slotProfile: () => Promise.resolve(profile),
      countOpenUploads: () => Promise.resolve(0),
      confirm: () => Promise.resolve('OK'),
    };
    const svc = new DocumentService({
      store,
      blobs: {
        presignGet: () => Promise.resolve('https://x.test/get'),
        presignPut: () => Promise.resolve({ url: 'https://x.test/put', headers: {} }),
        head: () => Promise.resolve({ sizeBytes: 1 }),
      },
      validation: { start: () => (calls.push('start'), Promise.resolve()) },
      rateLimit: { hit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }) } as never,
      ids: { next: () => '11111111-1111-4111-8111-111111111111' as never },
      now: () => new Date(),
    });
    return { svc, calls };
  }

  it('upload-url and confirm answer 409 STATE_CONFLICT when the slot group is frozen, before any row or sandbox job; control: open slot proceeds', async () => {
    const frozen = service(true);
    await expect(
      frozen.svc.uploadUrl('a', { slot_group_id: 'g', mime: 'application/pdf', size_bytes: 1 } as never),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    await expect(frozen.svc.confirm('a', 'd', { sha256: 'a'.repeat(64) })).rejects.toBeInstanceOf(ApiError);
    expect(frozen.calls).toEqual([]);
    const open = service(false);
    await open.svc.uploadUrl('a', { slot_group_id: 'g', mime: 'application/pdf', size_bytes: 1 } as never);
    expect(open.calls).toEqual(['createUpload']);
  });

  describe('[T6-G3][TC-18 7] health data presented in person is never uploaded', () => {
    const upload = (svc: DocumentService, health = false) =>
      svc.uploadUrl('a', {
        slot_group_id: 'g',
        mime: 'application/pdf',
        size_bytes: 1,
        ...(health ? { art9_consent: art9Consent() } : {}),
      } as never);

    it('a health slot whose every bound item is ON_ARRIVAL answers 409 STATE_CONFLICT before any row exists: the registered codes and a health-like UNKNOWN code', async () => {
      for (const code of ['OCCUPATIONAL_MEDICAL_EXAM', 'MEDICAL_CERTIFICATE', 'ZZ_MEDICAL_SAMPLE']) {
        const closed = service(false, { requirementCode: code, phases: ['ON_ARRIVAL', 'ON_ARRIVAL'] });
        await expect(upload(closed.svc), code).rejects.toMatchObject({
          code: 'STATE_CONFLICT',
          message: expect.stringContaining('presented in person on arrival'),
        });
        expect(closed.calls, code).toEqual([]);
      }
    });

    it('CONTROL: a SUBMISSION-phase health item (or a mix) still takes an upload; so does a non-health ON_ARRIVAL code and an unknown non-health code', async () => {
      for (const profile of [
        { requirementCode: 'MEDICAL_CERTIFICATE', phases: ['SUBMISSION'] },
        { requirementCode: 'MEDICAL_CERTIFICATE', phases: ['ON_ARRIVAL', 'SUBMISSION'] },
        { requirementCode: 'ALL_ORIGINAL_DOCS_AND_VISA', phases: ['ON_ARRIVAL'] },
        { requirementCode: 'ZZ_UNREGISTERED_SAMPLE', phases: ['ON_ARRIVAL'] },
      ]) {
        const open = service(false, profile);
        // a health slot takes its upload under the Art. 9 consent (refused without it: t7-mq-vault-apps.it)
        await upload(open.svc, profile.requirementCode === 'MEDICAL_CERTIFICATE');
        expect(open.calls, profile.requirementCode).toEqual(['createUpload']);
      }
    });
  });
});
