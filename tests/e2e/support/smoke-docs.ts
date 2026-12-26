/**
 * Document fixtures of `pnpm smoke:t5`: the committed manifest, the pre-flight of every fixture through the REAL doc-sandbox, and the
 * replay cassettes derived from the manifest (never from what the run measured, so a changed sandbox image fails loudly instead of
 * quietly re-keying the model).
 *
 * The VLM cassette key contains the SHA-256 of the preview raster the sandbox produced, which is deterministic only for a pinned image.
 * `manifest.json` pins it per fixture; pre-flight compares and fails with SANDBOX_PREVIEW_DRIFT naming the fixture. `pnpm smoke:t5:rekey`
 * rewrites only the measured fields of the manifest and the cassette hashes.
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cassetteKey,
  cassetteMaterialFor,
  sanitizeUntrusted,
  writeCassette,
  type Cassette,
} from '@prometheus/ai';
import { loadCoreConfig } from '@prometheus/config/dev';
import {
  type DocVlmResult,
  type EssayReviewResult,
  type PreviewFraming,
  SandboxPutHeaders,
} from '@prometheus/contracts';
import { HttpSandboxClient } from '@prometheus/infra-adapters/sandbox';
import {
  FileSecretsAdapter,
  S3BlobEraserAdapter,
  S3BlobStoreAdapter,
  S3VaultBlobStore,
} from '@prometheus/infra-adapters/local';
import { GOOD, td3Lines } from '../../../apps/core/test/support/passport-fixtures.js';
import {
  handlingOf,
  readsPreview,
  sandboxDeclaredType,
} from '../../../apps/core/src/modules/vault/domain/requirement-handling.js';
import { StepFailed, ROOT, check } from './smoke-kit.js';

export const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/smoke-t5/', import.meta.url));
const MANIFEST = join(FIXTURE_DIR, 'manifest.json');
export const sha256 = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex');

export type Answer = 'PASSPORT' | 'CERTIFICATE' | 'TRANSCRIPT' | 'OTHER';

export interface CassetteSpec {
  /** The slot code the document is uploaded to (the `slot` variable of the call). */
  readonly slot: string;
  readonly answer: Answer;
  /** SHA-256 of the cassette file built with the canonical document number. */
  readonly cassette_sha256: string;
}

export interface FixtureEntry {
  readonly fixture: string;
  readonly file_sha256: string;
  readonly mime: 'application/pdf' | 'image/png' | 'image/jpeg';
  /** The Wiki requirement code the pre-flight declares (the sandbox is told `sandboxDeclaredType` of it). */
  readonly requirement_code: string;
  readonly expect: {
    readonly preview_framing: PreviewFraming;
    readonly preview_sha256: string | null;
    readonly pades_present: boolean;
    readonly out_eq_input: boolean;
    /** The bounded text the sandbox extracted (TEXT slots only). */
    readonly extracted_text: string | null;
  };
  readonly cassettes: readonly CassetteSpec[];
}

export interface Manifest {
  readonly label: 'SMOKE_T5_FIXTURES';
  readonly fixtures: readonly FixtureEntry[];
}

export const loadManifest = (): Manifest => JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest;
export const fixtureBytes = (name: string): Buffer => readFileSync(join(FIXTURE_DIR, name));
export const entryOf = (m: Manifest, name: string): FixtureEntry => {
  const e = m.fixtures.find((f) => f.fixture === name);
  if (e === undefined) throw new StepFailed(`fixture ${name} is not in manifest.json`);
  return e;
};

/** The static part of a manifest entry: what each fixture is for. `rekey` fills the measured fields. */
export const PLAN: ReadonlyArray<{
  fixture: string;
  mime: FixtureEntry['mime'];
  requirement_code: string;
  slots: ReadonlyArray<{ slot: string; answer: Answer }>;
}> = [
  {
    fixture: 'passport.png',
    mime: 'image/png',
    requirement_code: 'PASSPORT',
    slots: [{ slot: 'PASSPORT', answer: 'PASSPORT' }],
  },
  { fixture: 'idaze.png', mime: 'image/png', requirement_code: 'PASSPORT', slots: [] },
  { fixture: 'photo.jpg', mime: 'image/jpeg', requirement_code: 'PASSPORT_PHOTO', slots: [] },
  {
    fixture: 'apostille.pdf',
    mime: 'application/pdf',
    requirement_code: 'HAGUE_APOSTILLE_ON_ATTESTAT',
    slots: [{ slot: 'HAGUE_APOSTILLE_ON_ATTESTAT', answer: 'CERTIFICATE' }],
  },
  { fixture: 'letter.pdf', mime: 'application/pdf', requirement_code: 'MOTIVATION_LETTER', slots: [] },
  {
    fixture: 'page.png',
    mime: 'image/png',
    requirement_code: 'TRANSCRIPT_OF_RECORDS',
    slots: [
      { slot: 'HIGH_SCHOOL_CERT_FINAL', answer: 'CERTIFICATE' },
      { slot: 'TRANSCRIPT_OF_RECORDS', answer: 'TRANSCRIPT' },
      { slot: 'APP_FEE_PROOF_85_PLN', answer: 'OTHER' },
    ],
  },
];

// ---- cassettes -----------------------------------------------------------------------------------------------

/** The synthetic passport of the journey's applicant A (`GOOD` of the TD3 test builder: MAMMADOV ELCHIN, born 1999-05-04). */
export const CANONICAL_DOC_NUMBER = GOOD.documentNumber;
export const APPLICANT_A = { fullNameLatin: 'Elchin Mammadov', dob: '1999-05-04' } as const;

function vlmAnswer(answer: Answer, docNumber: string): DocVlmResult {
  const base: DocVlmResult = {
    doc_class: 'OTHER',
    confidence: 0.96,
    tamper_flags: [],
    mrz_lines: null,
    printed_name_latin: null,
    expiry_date: null,
  };
  if (answer === 'PASSPORT')
    return {
      ...base,
      doc_class: 'PASSPORT_BIO',
      mrz_lines: td3Lines({ ...GOOD, documentNumber: docNumber }),
      printed_name_latin: 'ELCHIN MAMMADOV',
      expiry_date: '2032-01-01',
    };
  return { ...base, doc_class: answer };
}

export function vlmCassette(
  slot: string,
  answer: Answer,
  previewSha256: string,
  docNumber: string,
): Cassette {
  const material = cassetteMaterialFor(
    {
      route: 'RTE-doc.vlm',
      vars: { declared_class: sandboxDeclaredType(slot, handlingOf(slot)), slot },
      images: [{ mime: 'image/jpeg', base64: '', sha256: previewSha256 }],
    },
    'gg.flash',
  );
  return {
    key: cassetteKey(material),
    material,
    note: `smoke:t5 doc.vlm ${slot}`,
    response: {
      kind: 'GENERATE',
      text: JSON.stringify(vlmAnswer(answer, docNumber)),
      inputTokens: 1_800,
      outputTokens: 260,
    },
  };
}

export interface Programme {
  readonly university: string;
  readonly programme: string;
  readonly degree_level: string;
  readonly admission_season: string;
}

/** One comment quoting the first words of the draft: no guarantee language, no rewritten passage. */
export function essayCassette(draftText: string, programme: Programme): Cassette {
  const draft = sanitizeUntrusted(draftText);
  const quote = draft.slice(0, 24);
  const review: EssayReviewResult = {
    comments: [
      {
        start: 0,
        end: quote.length,
        quote,
        category: 'SPECIFICITY',
        comment: 'Which network did you build first, and what did it connect?',
      },
    ],
    overall: ['A concrete opening.'],
  };
  const material = cassetteMaterialFor(
    {
      route: 'RTE-essay.review',
      vars: { programme },
      untrusted: [{ kind: 'pdf', url: 'draft', text: draft }],
    },
    'gg.flash',
  );
  return {
    key: cassetteKey(material),
    material,
    note: 'smoke:t5 essay.review',
    response: { kind: 'GENERATE', text: JSON.stringify(review), inputTokens: 900, outputTokens: 420 },
  };
}

const cassetteText = (c: Cassette): string => `${JSON.stringify(c, null, 2)}\n`;

/** Every cassette of the manifest, built with the run's passport number; also verifies the pinned hashes (built with the canonical number). */
export function buildCassettes(m: Manifest, docNumber: string): Cassette[] {
  const out: Cassette[] = [];
  for (const f of m.fixtures)
    for (const c of f.cassettes) {
      const preview = f.expect.preview_sha256;
      if (preview === null) throw new StepFailed(`fixture ${f.fixture} has a cassette but no preview hash`);
      const pinned = sha256(cassetteText(vlmCassette(c.slot, c.answer, preview, CANONICAL_DOC_NUMBER)));
      if (pinned !== c.cassette_sha256)
        throw new StepFailed(
          `CASSETTE_DRIFT: ${f.fixture} / ${c.slot}: the cassette builder changed (run smoke:t5:rekey)`,
        );
      out.push(vlmCassette(c.slot, c.answer, preview, docNumber));
    }
  return out;
}

/** Writes the repo cassettes plus the smoke's own into one fresh directory (the replay store reads one flat directory). */
export function cassetteDirectory(extra: readonly Cassette[]): string {
  const dir = join(ROOT, '.turbo', 'scratch', `smoke5-cassettes-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  const base = join(ROOT, 'cassettes');
  for (const f of readdirSync(base).filter((n) => n.endsWith('.json')))
    copyFileSync(join(base, f), join(dir, f));
  for (const c of extra) writeCassette(dir, c);
  return dir;
}

// ---- pre-flight through the real sandbox -------------------------------------------------------------------

export interface Measured {
  readonly preview_framing: PreviewFraming;
  readonly preview_sha256: string | null;
  readonly pades_present: boolean;
  readonly out_eq_input: boolean;
  readonly extracted_text: string | null;
  readonly rejected: string | null;
}

/** The sandbox container restarts to recycle itself and while it is busy: wait for it (up to a minute), never give up on the first 'not healthy'. */
async function runWithRetry<T>(job: () => Promise<T>): Promise<T> {
  const until = Date.now() + 60_000;
  for (;;) {
    try {
      return await job();
    } catch (error) {
      if (
        Date.now() > until ||
        !(error instanceof Error) ||
        !/not healthy|busy|unavailable|ECONN|fetch failed|answered 5[0-9][0-9]/i.test(error.message)
      )
        throw error;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}

export async function measureThroughSandbox(
  entry: Pick<FixtureEntry, 'fixture' | 'mime' | 'requirement_code'>,
): Promise<Measured> {
  const config = loadCoreConfig(process.env);
  const vault = config.vaultBlobs;
  if (vault === undefined || config.sandboxUrl === undefined)
    throw new StepFailed('the sandbox / object store are not configured');
  const secrets = new FileSecretsAdapter(config.secretsDir);
  const s3 = {
    endpoint: vault.endpoint,
    region: vault.region,
    accessKeyId: vault.accessKeyId,
    secretAccessKey: await secrets.getSecret('s3_secret_access_key'),
  };
  const store = new S3VaultBlobStore({
    ...s3,
    sandboxEndpoint: vault.sandboxEndpoint,
    quarantineBucket: vault.quarantineBucket,
    cleanVaultBucket: vault.cleanVaultBucket,
    exportsBucket: vault.exportsBucket,
  });
  const quarantine = new S3BlobEraserAdapter({ ...s3, bucket: vault.quarantineBucket });
  const clean = new S3BlobEraserAdapter({ ...s3, bucket: vault.cleanVaultBucket });
  const client = new HttpSandboxClient({
    baseUrl: config.sandboxUrl,
    privateJwk: await secrets.getSecret('sandbox_job_signing_private_jwk'),
  });
  const bytes = fixtureBytes(entry.fixture);
  const id = randomUUID();
  const base = `doc/smoke-preflight/${id}`;
  const handling = handlingOf(entry.requirement_code);
  try {
    const put = await store.presignPut({
      bucket: 'quarantine',
      key: `${base}/q`,
      ttlSeconds: 120,
      audience: 'CLIENT',
      contentType: entry.mime,
      contentLength: bytes.length,
    });
    const up = await fetch(put.url, {
      method: 'PUT',
      headers: put.headers,
      body: new Uint8Array(bytes),
    });
    if (!up.ok) throw new StepFailed(`pre-flight upload of ${entry.fixture} answered ${up.status}`);
    const forSandbox = { ttlSeconds: 120, audience: 'SANDBOX' } as const;
    const output = { ...forSandbox, bucket: 'clean-vault' } as const;
    const cleanLink = await store.presignPut({ ...output, key: `${base}/c` });
    const previewLink = readsPreview(handling)
      ? await store.presignPut({ ...output, key: `${base}/p`, contentType: 'image/jpeg' })
      : undefined;
    const request = {
      job_id: randomUUID(),
      input_url: await store.presignGet({ ...forSandbox, bucket: 'quarantine', key: `${base}/q` }),
      declared_sha256: sha256(bytes),
      declared_mime: entry.mime,
      declared_type: sandboxDeclaredType(entry.requirement_code, handling),
      clean_put_url: cleanLink.url,
      clean_put_headers: SandboxPutHeaders.parse(cleanLink.headers),
      ...(previewLink === undefined
        ? {}
        : {
            preview_put_url: previewLink.url,
            preview_put_headers: SandboxPutHeaders.parse(previewLink.headers),
          }),
      want_text: handling.kind === 'TEXT',
      max_pages: 50,
    };
    const res = await runWithRetry(() => client.runJob(request));
    if (res.outcome !== 'OK')
      return {
        preview_framing: 'NOT_APPLICABLE',
        preview_sha256: null,
        pades_present: false,
        out_eq_input: false,
        extracted_text: null,
        rejected: res.reject_code,
      };
    return {
      preview_framing: res.preview_framing,
      preview_sha256: res.preview_sha256,
      pades_present: res.pades_present,
      out_eq_input: res.out_sha256 === sha256(bytes),
      extracted_text: res.extracted_text,
      rejected: null,
    };
  } finally {
    for (const k of [`${base}/q`]) await quarantine.deleteObject(k);
    for (const k of [`${base}/c`, `${base}/p`]) await clean.deleteObject(k);
    store.destroy();
    quarantine.destroy();
    clean.destroy();
  }
}

/** Step 0: the committed hashes of the files, then every fixture through the real sandbox against the manifest. */
export async function preflight(m: Manifest): Promise<void> {
  for (const f of m.fixtures) {
    const actual = sha256(fixtureBytes(f.fixture));
    if (actual !== f.file_sha256)
      throw new StepFailed(`FIXTURE_CHANGED: ${f.fixture} is ${actual}, manifest says ${f.file_sha256}`);
    const got = await measureThroughSandbox(f);
    check(got.rejected === null, `pre-flight: the sandbox rejected ${f.fixture}`, got.rejected);
    const want = f.expect;
    for (const key of [
      'preview_framing',
      'preview_sha256',
      'pades_present',
      'out_eq_input',
      'extracted_text',
    ] as const)
      if (got[key] !== want[key])
        throw new StepFailed(
          `SANDBOX_PREVIEW_DRIFT: ${f.fixture} ${key}: measured ${JSON.stringify(got[key])}, manifest ${JSON.stringify(want[key])} (run smoke:t5:rekey after reviewing the image change)`,
        );
  }
}

/** `smoke:t5:rekey`: measure every fixture and rewrite the manifest (the measured fields and the cassette hashes only). */
export async function rekey(): Promise<Manifest> {
  const fixtures: FixtureEntry[] = [];
  for (const p of PLAN) {
    const file_sha256 = sha256(fixtureBytes(p.fixture));
    const got = await measureThroughSandbox(p);
    check(got.rejected === null, `rekey: the sandbox rejected ${p.fixture}`, got.rejected);
    const cassettes: CassetteSpec[] = p.slots.map((s) => {
      if (got.preview_sha256 === null)
        throw new StepFailed(`${p.fixture} has no preview to key a cassette on`);
      return {
        slot: s.slot,
        answer: s.answer,
        cassette_sha256: sha256(
          cassetteText(vlmCassette(s.slot, s.answer, got.preview_sha256, CANONICAL_DOC_NUMBER)),
        ),
      };
    });
    fixtures.push({
      fixture: p.fixture,
      file_sha256,
      mime: p.mime,
      requirement_code: p.requirement_code,
      expect: {
        preview_framing: got.preview_framing,
        preview_sha256: got.preview_sha256,
        pades_present: got.pades_present,
        out_eq_input: got.out_eq_input,
        extracted_text: got.extracted_text,
      },
      cassettes,
    });
  }
  const manifest: Manifest = { label: 'SMOKE_T5_FIXTURES', fixtures };
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** HEAD of a vault object with the application's own credentials: `true` when it exists. */
export async function objectExists(
  bucket: 'quarantine' | 'clean-vault' | 'exports',
  key: string,
): Promise<boolean> {
  const config = loadCoreConfig(process.env);
  const vault = config.vaultBlobs;
  if (vault === undefined) throw new StepFailed('the object store is not configured');
  const secrets = new FileSecretsAdapter(config.secretsDir);
  const store = new S3VaultBlobStore({
    endpoint: vault.endpoint,
    region: vault.region,
    accessKeyId: vault.accessKeyId,
    secretAccessKey: await secrets.getSecret('s3_secret_access_key'),
    sandboxEndpoint: vault.sandboxEndpoint,
    quarantineBucket: vault.quarantineBucket,
    cleanVaultBucket: vault.cleanVaultBucket,
    exportsBucket: vault.exportsBucket,
  });
  try {
    return (await store.head(bucket, key)) !== undefined;
  } finally {
    store.destroy();
  }
}

/** A bucket of the vault opened with the application's own credentials (`fn` runs and the client is closed). */
async function withBucket<T>(
  bucket: 'clean-vault' | 'exports',
  fn: (store: S3BlobStoreAdapter) => Promise<T>,
): Promise<T> {
  const config = loadCoreConfig(process.env);
  const vault = config.vaultBlobs;
  if (vault === undefined) throw new StepFailed('the object store is not configured');
  const secrets = new FileSecretsAdapter(config.secretsDir);
  const store = new S3BlobStoreAdapter({
    endpoint: vault.endpoint,
    region: vault.region,
    accessKeyId: vault.accessKeyId,
    secretAccessKey: await secrets.getSecret('s3_secret_access_key'),
    bucket: bucket === 'exports' ? vault.exportsBucket : vault.cleanVaultBucket,
  });
  try {
    return await fn(store);
  } finally {
    store.destroy();
  }
}

/** Writes the object the sandbox's CDR would have left in `clean-vault` (the stage seeds a document the sandbox pipeline is not needed for). */
export const putCleanObject = (key: string, bytes: Uint8Array, contentType: string): Promise<void> =>
  withBucket('clean-vault', async (s) => void (await s.putIfAbsent(key, bytes, contentType)));

/** Every key of the `exports` bucket under `prefix` (the Stage 8 archives). */
export const exportKeys = (prefix: string): Promise<string[]> =>
  withBucket('exports', (s) => s.listKeys(prefix));
