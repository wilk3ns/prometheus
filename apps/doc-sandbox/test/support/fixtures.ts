import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeJpeg, PdfBuilder } from '../../src/raster.js';

/** Test fixtures of the sandbox ITs: hand-assembled PDFs (hidden text, active content, a REAL CMS signature) and a TD3-shaped bio page. */
export const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

class Doc {
  private readonly out: Buffer[] = [];
  private length = 0;
  private readonly offsets = new Map<number, number>();
  push(s: string | Buffer): void {
    const b = typeof s === 'string' ? Buffer.from(s, 'latin1') : s;
    this.out.push(b);
    this.length += b.length;
  }
  object(id: number, body: string | Buffer): void {
    this.offsets.set(id, this.length);
    this.push(`${id} 0 obj\n`);
    this.push(body);
    this.push('\nendobj\n');
  }
  get size(): number {
    return this.length;
  }
  finish(root = 1): Buffer {
    const start = this.length;
    const n = Math.max(...this.offsets.keys()) + 1;
    let x = `xref\n0 ${n}\n0000000000 65535 f \n`;
    for (let i = 1; i < n; i += 1) x += `${String(this.offsets.get(i) ?? 0).padStart(10, '0')} 00000 n \n`;
    this.push(`${x}trailer\n<< /Root ${root} 0 R /Size ${n} >>\nstartxref\n${start}\n%%EOF\n`);
    return Buffer.concat(this.out);
  }
}

const stream = (dict: string, data: string): string =>
  `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
const FONT = '/Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>';

export interface PlainOptions {
  readonly visible?: string;
  /** White 1 pt text: present in the content stream, invisible on the page. */
  readonly hidden?: string;
  readonly javascript?: boolean;
  readonly pages?: number;
  /** Visible text, one line per entry (a text layer of several lines); replaces `visible`. */
  readonly lines?: readonly string[];
  /** `[width, height]` in points (default US Letter portrait 612 x 792). */
  readonly mediaBox?: readonly [number, number];
}

export function plainPdf(o: PlainOptions = {}): Buffer {
  const pages = o.pages ?? 1;
  const d = new Doc();
  d.push('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n');
  d.object(
    1,
    `<< /Type /Catalog /Pages 2 0 R${o.javascript === true ? ' /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >>' : ''} >>`,
  );
  const kids = Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(' ');
  d.object(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
  const top = (o.mediaBox?.[1] ?? 792) - 92;
  for (let i = 0; i < pages; i += 1) {
    const shown =
      o.lines === undefined
        ? `BT /F1 24 Tf 72 ${top} Td (${o.visible ?? 'Transcript of records'}) Tj ET`
        : `BT /F1 12 Tf 72 ${top} Td 16 TL ${o.lines.map((l) => `(${l}) '`).join(' ')} ET`;
    const content = `${shown}${
      o.hidden === undefined ? '' : ` BT 1 g /F1 1 Tf 72 10 Td (${o.hidden}) Tj ET`
    }`;
    d.object(
      3 + i * 2,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${o.mediaBox?.[0] ?? 612} ${o.mediaBox?.[1] ?? 792}] /Contents ${4 + i * 2} 0 R ${FONT} >>`,
    );
    d.object(4 + i * 2, stream('', content));
  }
  return d.finish();
}

/** A PDF whose only object is a raw stream holding the EICAR test string (ClamAV scans decoded streams as files). */
export function eicarPdf(): Buffer {
  const d = new Doc();
  d.push('%PDF-1.7\n');
  d.object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  d.object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  d.object(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>');
  d.object(4, stream('', ''));
  d.object(5, stream('/Type /EmbeddedFile', EICAR));
  return d.finish();
}

const SIG_HEX = 8192;
export interface SignedOptions {
  readonly javascript?: boolean;
  /** Bytes appended AFTER the signed range (an unsigned incremental save). */
  readonly trailing?: string;
  /** Sign, then corrupt one signed byte (the CMS digest no longer matches). */
  readonly tamper?: boolean;
  /**
   * A /ByteRange the digest still VERIFIES but that is not sound (TC-14 HIGH-4), so only the structural check can refuse it:
   *  - `PREFIX_SHIFT`: the signed range starts at byte 9 (the header and its first bytes are unsigned); `r[2]+r[3]` is still the file size.
   *  - `WIDE_GAP`: the unsigned gap swallows an embedded `obj` after the `/Contents` string and ends on a `>`.
   */
  readonly range?: 'PREFIX_SHIFT' | 'WIDE_GAP';
}

/** A PDF with a REAL detached CMS signature (self-signed key made by `openssl`): ByteRange 0..EOF unless `trailing` is set. */
export function signedPdf(o: SignedOptions = {}): Buffer {
  const d = new Doc();
  d.push('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n');
  d.object(
    1,
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /SigFlags 3 >>' +
      (o.javascript === true ? ' /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >>' : '') +
      ' >>',
  );
  d.object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  d.object(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Annots [5 0 R] ${FONT} >>`,
  );
  d.object(4, stream('', 'BT /F1 24 Tf 72 700 Td (Electronic apostille) Tj ET'));
  d.object(
    5,
    '<< /Type /Annot /Subtype /Widget /FT /Sig /Rect [0 0 0 0] /P 3 0 R /T (Sig1) /F 132 /V 6 0 R >>',
  );
  const unsigned =
    o.range === 'WIDE_GAP' ? ' /Unsigned (7 0 obj << /OpenAction << /S /JavaScript >> >> endobj)' : '';
  const placeholder = `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 0000000000 0000000000 0000000000] /Contents <${'0'.repeat(SIG_HEX)}>${unsigned} /M (D:20260101000000Z) >>`;
  d.object(6, placeholder);
  const file = d.finish();
  const text = file.toString('latin1');
  const lt = text.indexOf('<', text.indexOf('/Contents <') + '/Contents '.length - 1);
  const hexEnd = text.indexOf('>', lt) + 1;
  // the gap of a sound range is exactly `<hex>`; WIDE_GAP extends it to the closing `>>` of the signature dictionary
  const gt = o.range === 'WIDE_GAP' ? text.indexOf(' >>', text.indexOf('/M (D:', hexEnd)) + 3 : hexEnd;
  const from = o.range === 'PREFIX_SHIFT' ? 9 : 0;
  const total = file.length + (o.trailing?.length ?? 0);
  const range = `[${from} ${String(lt - from).padStart(10, '0')} ${String(gt).padStart(10, '0')} ${String(file.length - gt).padStart(10, '0')}]`;
  const patched = Buffer.from(text.replace('[0 0000000000 0000000000 0000000000]', range), 'latin1');
  const signedBytes = Buffer.concat([patched.subarray(from, lt), patched.subarray(gt)]);
  const cms = cmsSign(signedBytes);
  const hex = cms.toString('hex').padEnd(SIG_HEX, '0');
  if (hex.length > SIG_HEX) throw new Error('signature does not fit the placeholder');
  const signed = Buffer.concat([
    patched.subarray(0, lt + 1),
    Buffer.from(hex, 'latin1'),
    patched.subarray(hexEnd - 1),
  ]);
  if (o.tamper === true) signed[40] = (signed[40] ?? 0) ^ 0xff;
  void total;
  return o.trailing === undefined ? signed : Buffer.concat([signed, Buffer.from(o.trailing, 'latin1')]);
}

function cmsSign(data: Buffer): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-sign-'));
  try {
    const subject = '/CN=Prometheus Test Notary';
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(dir, 'k.pem'),
        '-out',
        join(dir, 'c.pem'),
        '-days',
        '2',
        '-subj',
        subject,
      ],
      { stdio: 'ignore' },
    );
    writeFileSync(join(dir, 'data'), data);
    execFileSync(
      'openssl',
      [
        'cms',
        '-sign',
        '-binary',
        '-in',
        join(dir, 'data'),
        '-signer',
        join(dir, 'c.pem'),
        '-inkey',
        join(dir, 'k.pem'),
        '-outform',
        'DER',
        '-out',
        join(dir, 'sig.der'),
        '-md',
        'sha256',
      ],
      { stdio: 'ignore' },
    );
    return readFileSync(join(dir, 'sig.der'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A bio page of `width` x `height` pixels with a sentinel-colour portrait box and a dark stripe band standing for the MRZ. */
export const PORTRAIT = { x0: 60, x1: 460, y0: 180, y1: 640 } as const;
export const SENTINEL = [255, 0, 255] as const;

export function bioPagePdf(width = 1420, height = 1000): { pdf: Buffer; sentinelPixels: number } {
  const data = new Uint8Array(width * height * 4);
  let sentinel = 0;
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      const inPortrait = x >= PORTRAIT.x0 && x < PORTRAIT.x1 && y >= PORTRAIT.y0 && y < PORTRAIT.y1;
      const inBand = y >= Math.floor(height * 0.78) && (x + y) % 9 < 4;
      const [r, g, b] = inPortrait ? SENTINEL : inBand ? ([20, 20, 20] as const) : ([245, 243, 236] as const);
      data.set([r, g, b, 255], o);
      if (inPortrait) sentinel += 1;
    }
  const builder = new PdfBuilder(200);
  builder.addPage(encodeJpeg({ width, height, data }, 95), width, height);
  return { pdf: builder.finish(), sentinelPixels: sentinel };
}
