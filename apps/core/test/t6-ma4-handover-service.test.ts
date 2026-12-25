import { Readable } from 'node:stream';
import { ApiError } from '@prometheus/contracts';
import { describe, expect, it } from 'vitest';
import {
  HandoverService,
  type HandoverDeps,
  type HandoverStore,
} from '../src/modules/vault/app/handover-service.js';

/**
 * [T6-M-A4][F-16][architect M-A4 C1 L-1] the post-write re-check of the handover: an archive whose row was erased (U-2) OR whose documents were
 * purged while the object was being written is never served; the object is erased and the row deleted. Control: a still-valid export is served.
 */
const NOW = new Date('2027-01-10T10:00:00Z');
const APPLICANT = '0b6f7a52-1c4e-4d1d-9a60-0123456789ab';
const DOC = '1c6f7a52-1c4e-4d1d-9a60-0123456789ab';
const EXPORT_ID = '2d6f7a52-1c4e-4d1d-9a60-0123456789ab';

const build = (stillValid: boolean) => {
  const calls: string[] = [];
  const seen: { validIds?: readonly string[] } = {};
  const store: HandoverStore = {
    plan: () =>
      Promise.resolve({
        documents: [
          {
            id: DOC,
            requirementCode: 'PASSPORT_BIO',
            mime: 'application/pdf',
            sizeBytes: 4,
            cleanKey: `doc/${DOC}/c`,
            purgeAfter: new Date(NOW.getTime() + 3 * 86_400_000),
          },
        ],
        blueprints: [],
      }),
    insertExport: () => (calls.push('insert'), Promise.resolve('INSERTED')),
    exportStillValid: (_id, ids) => (
      (seen.validIds = ids),
      calls.push('valid?'),
      Promise.resolve(stillValid)
    ),
    deleteExport: () => (calls.push('deleteRow'), Promise.resolve()),
  };
  const deps: HandoverDeps = {
    store,
    links: {
      presignGet: () => Promise.resolve('https://exports.test/x'),
    } as unknown as HandoverDeps['links'],
    objects: {
      readCleanVault: () => Promise.resolve(Readable.from([Buffer.from('%PDF')])),
      putExport: async (_key, body) => {
        calls.push('put');
        for await (const chunk of body) void chunk;
      },
    },
    exportsEraser: {
      bucket: 'exports',
      deleteObject: () => (calls.push('eraseObject'), Promise.resolve('DELETED')),
    } as unknown as HandoverDeps['exportsEraser'],
    rateLimit: { hit: () => Promise.resolve({ allowed: true }) } as unknown as HandoverDeps['rateLimit'],
    ids: { next: () => EXPORT_ID } as unknown as HandoverDeps['ids'],
    now: () => NOW,
    season: '2027-FALL',
    log: () => undefined,
  };
  return { service: new HandoverService(deps), calls, seen };
};

describe('[T6-M-A4][F-16] the handover post-write re-check', () => {
  it('a document purged (or the row erased) while the object was written: NOT_FOUND, the object is erased and the row deleted; the check names the archive documents', async () => {
    const t = build(false);
    await expect(t.service.archive(APPLICANT)).rejects.toMatchObject({
      constructor: ApiError,
      code: 'NOT_FOUND',
    });
    expect(t.seen.validIds).toEqual([DOC]);
    expect(t.calls).toEqual(['insert', 'put', 'valid?', 'eraseObject', 'deleteRow']);
  });

  it('CONTROL: a still-valid export is served and nothing is erased', async () => {
    const t = build(true);
    const out = await t.service.archive(APPLICANT);
    expect(out['export_id']).toBe(EXPORT_ID);
    expect(t.calls).toEqual(['insert', 'put', 'valid?']);
  });
});
