import { Buffer } from 'node:buffer';
import jpeg from 'jpeg-js';
import { MAX_PIXELS, type Bitmap } from './png.js';

/** Raster helpers: the P6 PPM `mutool draw` writes, JPEG encode / decode, the passport preview mask, and a minimal PDF writer. */
export class RasterRefused extends Error {
  override readonly name = 'RasterRefused';
  constructor(
    message: string,
    readonly code: 'PIXEL_LIMIT' | 'PDF_UNPARSABLE',
  ) {
    super(message);
  }
}

/** P6 (binary RGB, maxval 255) -> RGBA. */
export function parsePpm(file: Buffer): Bitmap {
  let at = 0;
  const token = (): string => {
    while (at < file.length && /\s/.test(String.fromCharCode(file[at] ?? 0))) at += 1;
    if (file[at] === 0x23) {
      while (at < file.length && file[at] !== 0x0a) at += 1;
      return token();
    }
    const start = at;
    while (at < file.length && !/\s/.test(String.fromCharCode(file[at] ?? 0))) at += 1;
    return file.subarray(start, at).toString('latin1');
  };
  if (token() !== 'P6') throw new RasterRefused('not a P6 raster', 'PDF_UNPARSABLE');
  const width = Number(token());
  const height = Number(token());
  const max = Number(token());
  at += 1;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || max !== 255)
    throw new RasterRefused('bad raster header', 'PDF_UNPARSABLE');
  if (width * height > MAX_PIXELS) throw new RasterRefused('pixel limit', 'PIXEL_LIMIT');
  if (file.length - at < width * height * 3) throw new RasterRefused('truncated raster', 'PDF_UNPARSABLE');
  const data = Buffer.alloc(width * height * 4, 255);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = file[at + i * 3] ?? 0;
    data[i * 4 + 1] = file[at + i * 3 + 1] ?? 0;
    data[i * 4 + 2] = file[at + i * 3 + 2] ?? 0;
  }
  return { width, height, data };
}

export function encodeJpeg(bitmap: Bitmap, quality: number): Buffer {
  return Buffer.from(
    jpeg.encode({ width: bitmap.width, height: bitmap.height, data: Buffer.from(bitmap.data) }, quality).data,
  );
}

export function decodeJpeg(bytes: Uint8Array): Bitmap {
  try {
    const d = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: 100,
      maxMemoryUsageInMB: 512,
    });
    if (d.width * d.height > MAX_PIXELS) throw new RasterRefused('pixel limit', 'PIXEL_LIMIT');
    return { width: d.width, height: d.height, data: d.data };
  } catch (error) {
    if (error instanceof RasterRefused) throw error;
    throw new RasterRefused('JPEG does not decode', 'PDF_UNPARSABLE');
  }
}

/** How the page-1 raster of a PASSPORT_BIO is framed (TECH_CONSULT-9 M8), by width / height. */
export type Framing = 'TD3_MRZ_BAND' | 'ID1' | 'OTHER';

export function framingOf(width: number, height: number): Framing {
  const aspect = width / height;
  if (aspect >= 1.35 && aspect <= 1.5) return 'TD3_MRZ_BAND';
  if (aspect >= 1.52 && aspect <= 1.65) return 'ID1';
  return 'OTHER';
}

/** First row kept by the TD3 preview: y >= 0.72 H, rounded UP to a multiple of 16 so the cut falls on a JPEG MCU boundary. */
export function keepFromRow(height: number): number {
  return Math.min(height, Math.ceil((height * 0.72) / 16) * 16);
}

/**
 * The passport VLM preview: everything above the MRZ band is filled with OPAQUE BLACK (not blurred: a blur leaves a ghost the model
 * could still read), full width. The portrait, the printed name block and the signature never reach the model; the zone does.
 * Mutates a COPY; the clean document is untouched.
 */
export function maskTd3(bitmap: Bitmap): Bitmap {
  const data = Uint8Array.from(bitmap.data);
  const rows = keepFromRow(bitmap.height);
  for (let y = 0; y < rows; y += 1)
    for (let x = 0; x < bitmap.width; x += 1) {
      const o = (y * bitmap.width + x) * 4;
      data[o] = 0;
      data[o + 1] = 0;
      data[o + 2] = 0;
      data[o + 3] = 255;
    }
  return { width: bitmap.width, height: bitmap.height, data };
}

/** Streams a PDF whose every page is one DCT (JPEG) image at `dpi`: a rebuilt document carries pixels and nothing else. */
export class PdfBuilder {
  private readonly parts: Buffer[] = [];
  private readonly offsets: number[] = [];
  private length = 0;
  private readonly pageIds: number[] = [];
  private nextId = 3; // 1 catalog, 2 pages

  constructor(private readonly dpi: number) {
    this.write('%PDF-1.4\n%\xC7\xEC\x8F\xA2\n');
  }

  private write(chunk: string | Buffer): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk;
    this.parts.push(buf);
    this.length += buf.length;
  }

  private object(id: number, body: string | Buffer): void {
    this.offsets[id] = this.length;
    this.write(`${id} 0 obj\n`);
    this.write(body);
    this.write('\nendobj\n');
  }

  addPage(jpegBytes: Buffer, width: number, height: number): void {
    const image = this.nextId;
    const content = this.nextId + 1;
    const page = this.nextId + 2;
    this.nextId += 3;
    const w = ((width * 72) / this.dpi).toFixed(2);
    const h = ((height * 72) / this.dpi).toFixed(2);
    this.object(
      image,
      Buffer.concat([
        Buffer.from(
          `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`,
          'latin1',
        ),
        jpegBytes,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
    const draw = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    this.object(content, `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    this.object(
      page,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${image} 0 R >> >> /Contents ${content} 0 R >>`,
    );
    this.pageIds.push(page);
  }

  finish(): Buffer {
    this.object(
      2,
      `<< /Type /Pages /Kids [${this.pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${this.pageIds.length} >>`,
    );
    this.object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    const xref = this.length;
    let table = `xref\n0 ${this.nextId}\n0000000000 65535 f \n`;
    for (let id = 1; id < this.nextId; id += 1)
      table += `${String(this.offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`;
    this.write(`${table}trailer\n<< /Size ${this.nextId} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return Buffer.concat(this.parts);
  }
}
