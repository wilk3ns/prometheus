import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SandboxJobRequest, SandboxJobResponse, SandboxPutHeaders } from '@prometheus/contracts';
import { PUT_LINK_HEADER_NAMES } from '@prometheus/infra-ports';
import { signJob } from '@prometheus/infra-adapters/sandbox';
import { JobVerifier, WINDOW_SECONDS } from '../src/signature.js';
import { parsePutHeaders } from '../src/put-headers.js';
import { parseJob } from '../src/server.js';

/** [T5-M-C][gate 5][TC-9 L5] the signed job envelope: signer (core side) and verifier (sandbox side) agree, and fail closed. */
const pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const sample = (): SandboxJobRequest => ({
  job_id: randomUUID(),
  input_url: 'http://minio:9000/quarantine/doc/x/q?X-Amz-Signature=abc',
  declared_sha256: 'a'.repeat(64),
  declared_mime: 'application/pdf',
  declared_type: 'TRANSCRIPT',
  clean_put_url: 'http://minio:9000/clean-vault/doc/x/c?X-Amz-Signature=abc',
  clean_put_headers: { 'x-ms-blob-type': 'BlockBlob' },
  preview_put_url: 'http://minio:9000/clean-vault/doc/x/p?X-Amz-Signature=abc',
  preview_put_headers: { 'content-type': 'image/jpeg', 'x-ms-blob-type': 'BlockBlob' },
  want_text: false,
  max_pages: 50,
});

describe('[T5-M-C][L5] ES256 job signature', () => {
  const { privateKey, publicKey } = pair();
  const jwk = publicKey.export({ format: 'jwk' });
  const body = Buffer.from(JSON.stringify(sample()));
  const now = 1_800_000_000_000;
  const at = Math.floor(now / 1000);

  it('a job signed by the core client verifies; the digest covers the RAW bytes (one changed byte fails)', () => {
    const verifier = new JobVerifier(jwk, () => now);
    const sig = signJob(privateKey, at, body);
    expect(verifier.verify(body, String(at), sig)).toBe('OK');
    const tampered = Buffer.from(body);
    tampered[10] = (tampered[10] ?? 0) ^ 1;
    expect(verifier.verify(tampered, String(at), sig)).toBe('BAD_SIGNATURE');
  });

  it('stale beyond 30 s either way is refused; exactly 30 s is accepted (control)', () => {
    const sig = (t: number) => signJob(privateKey, t, body);
    const v = new JobVerifier(jwk, () => now);
    expect(v.verify(body, String(at - WINDOW_SECONDS - 1), sig(at - WINDOW_SECONDS - 1))).toBe('STALE');
    expect(v.verify(body, String(at + WINDOW_SECONDS + 1), sig(at + WINDOW_SECONDS + 1))).toBe('STALE');
    expect(v.verify(body, String(at - WINDOW_SECONDS), sig(at - WINDOW_SECONDS))).toBe('OK');
  });

  it('missing / malformed headers and a foreign key are refused; the issued-at header cannot be swapped for another second', () => {
    const v = new JobVerifier(jwk, () => now);
    const sig = signJob(privateKey, at, body);
    expect(v.verify(body, undefined, sig)).toBe('MISSING');
    expect(v.verify(body, String(at), undefined)).toBe('MISSING');
    expect(v.verify(body, String(at), sig.replace('v1=', 'v2='))).toBe('MISSING');
    expect(v.verify(body, String(at + 1), sig)).toBe('BAD_SIGNATURE');
    const stranger = pair().privateKey;
    expect(v.verify(body, String(at), signJob(stranger, at, body))).toBe('BAD_SIGNATURE');
  });

  it('a job id is accepted once inside the window (replay refused)', () => {
    const v = new JobVerifier(jwk, () => now);
    const id = randomUUID();
    expect(v.firstSight(id)).toBe(true);
    expect(v.firstSight(id)).toBe(false);
    expect(v.firstSight(randomUUID())).toBe(true);
  });
});

describe('[T5-M-C] the hand-written envelope validator equals the contract', () => {
  it('every contract-valid request is accepted, with and without a preview URL', () => {
    const full = sample();
    expect(parseJob(JSON.parse(JSON.stringify(full)))).toMatchObject({
      job_id: full.job_id,
      max_pages: 50,
      clean_put: { url: full.clean_put_url, headers: full.clean_put_headers },
      preview_put: { url: full.preview_put_url, headers: full.preview_put_headers },
    });
    const bare: Partial<SandboxJobRequest> = { ...full };
    delete bare.preview_put_url;
    delete bare.preview_put_headers;
    expect(SandboxJobRequest.safeParse(bare).success).toBe(true);
    expect(parseJob(bare)).toMatchObject({ job_id: full.job_id });
    expect(parseJob(bare)?.preview_put).toBeUndefined();
  });

  it.each([
    ['an unknown member', { ...sample(), extra: 1 }],
    ['a non-uuid job id', { ...sample(), job_id: 'nope' }],
    ['a file: url', { ...sample(), input_url: 'file:///etc/passwd' }],
    ['a short hash', { ...sample(), declared_sha256: 'abc' }],
    ['an unsupported mime', { ...sample(), declared_mime: 'text/html' }],
    ['a lower-case type', { ...sample(), declared_type: 'transcript' }],
    ['51 pages', { ...sample(), max_pages: 51 }],
    ['no headers beside the clean url', { ...sample(), clean_put_headers: undefined }],
    ['a preview url without its headers', { ...sample(), preview_put_headers: undefined }],
    ['preview headers without their url', { ...sample(), preview_put_url: undefined }],
  ])('%s is refused by BOTH the validator and the contract', (_name, value) => {
    expect(parseJob(value)).toBeUndefined();
    expect(SandboxJobRequest.safeParse(value).success).toBe(false);
  });

  describe('[ADR-S-T8-17] the upload headers: one closed list on both sides', () => {
    // as they arrive: parsed from JSON text, where `__proto__` is an ordinary own member
    const REFUSED: Array<[string, string]> = [
      ['x-ms-copy-source', '{"x-ms-copy-source":"https://a.example/b"}'],
      ['x-ms-blob-content-type', '{"x-ms-blob-content-type":"text/html"}'],
      ['x-ms-meta-*', '{"x-ms-meta-a":"b"}'],
      ['x-ms-tags', '{"x-ms-tags":"a=b"}'],
      ['x-ms-version', '{"x-ms-version":"2026-10-06"}'],
      ['host', '{"host":"a.example"}'],
      ['authorization', '{"authorization":"Bearer x"}'],
      ['content-length', '{"content-length":"1"}'],
      ['a capitalised name', '{"Content-Type":"image/jpeg"}'],
      ['__proto__', '{"__proto__":{"host":"a.example"}}'],
      ['constructor', '{"constructor":"BlockBlob"}'],
      ['a page blob', '{"x-ms-blob-type":"PageBlob"}'],
      ['another case of the value', '{"x-ms-blob-type":"blockblob"}'],
      ['text/html', '{"content-type":"text/html"}'],
      ['a parameter after the type', '{"content-type":"image/jpeg; charset=utf-8"}'],
      ['CR LF in a value', '{"content-type":"image/jpeg\\r\\nhost: a.example"}'],
      ['a line feed after the literal', '{"x-ms-blob-type":"BlockBlob\\n"}'],
      ['an array as a value', '{"content-type":["image/jpeg"]}'],
      ['a number', '{"x-ms-blob-type":1}'],
      ['null as a value', '{"content-type":null}'],
      ['an array', '[]'],
      ['a string', '"image/jpeg"'],
      ['null', 'null'],
      ['one good and one bad member', '{"x-ms-blob-type":"BlockBlob","x-ms-tags":"a=b"}'],
    ];

    it.each(REFUSED)('%s is refused by BOTH, in either place, and with it the whole job', (_name, text) => {
      for (const member of ['clean_put_headers', 'preview_put_headers']) {
        const job = { ...sample(), [member]: JSON.parse(text) as unknown };
        expect(parseJob(job), member).toBeUndefined();
        expect(SandboxJobRequest.safeParse(job).success, member).toBe(false);
      }
    });

    it('CONTROL: every combination of the literals is accepted by BOTH and passed on unchanged', () => {
      const types = [undefined, 'application/pdf', 'image/jpeg', 'image/png'];
      for (const type of types)
        for (const blob of [undefined, 'BlockBlob']) {
          const headers = {
            ...(type === undefined ? {} : { 'content-type': type }),
            ...(blob === undefined ? {} : { 'x-ms-blob-type': blob }),
          };
          const job = { ...sample(), clean_put_headers: headers };
          expect(parseJob(job)?.clean_put.headers).toEqual(headers);
          expect(SandboxJobRequest.safeParse(job).success).toBe(true);
        }
    });

    it('CONTROL: a schema that knows one name more, or one less, is told apart from the validator', () => {
      const names = Object.keys(SandboxPutHeaders.shape);
      const accepted = (name: string): boolean =>
        ['BlockBlob', 'image/jpeg'].some((value) => parsePutHeaders({ [name]: value }) !== undefined);
      expect(names.filter((name) => !accepted(name))).toEqual([]);
      expect([...names, 'x-ms-tags'].filter((name) => !accepted(name))).toEqual(['x-ms-tags']);
      expect([...names].sort()).toEqual([...PUT_LINK_HEADER_NAMES].sort());
    });
  });

  it('the response shapes the sandbox produces parse against the contract', () => {
    const ok = {
      job_id: randomUUID(),
      outcome: 'OK',
      input_sha256: 'a'.repeat(64),
      out_sha256: 'b'.repeat(64),
      out_size_bytes: 10,
      out_mime: 'application/pdf',
      preview_sha256: null,
      preview_framing: 'NOT_APPLICABLE',
      preview_screen: 'NOT_APPLICABLE',
      pades_present: false,
      pages: 1,
      preview_pages: 0,
      extracted_text: null,
      recycled: false,
    };
    expect(SandboxJobResponse.safeParse(ok).success).toBe(true);
    expect(
      SandboxJobResponse.safeParse({
        job_id: randomUUID(),
        outcome: 'REJECTED',
        reject_code: 'INFECTED',
        input_sha256: null,
        recycled: true,
      }).success,
    ).toBe(true);
    expect(SandboxJobResponse.safeParse({ ...ok, reject_code: 'INFECTED' }).success).toBe(false);
  });
});
