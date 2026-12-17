/** A streaming reader for the tar that `docker export` writes (ustar, GNU long names `L`, pax `x` path records). Yields `{ path, type, size, content, offset }` one entry at a time; `offset` is where the entry's data starts in the stream. */
const BLOCK = 512;

function field(header, from, length) {
  const raw = header.subarray(from, from + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? raw.length : end).toString('utf8');
}

function octal(header, from, length) {
  const text = field(header, from, length).trim();
  if (text === '') return 0;
  return Number.parseInt(text, 8);
}

function paxPath(body) {
  let rest = body;
  while (rest.length > 0) {
    const space = rest.indexOf(0x20);
    if (space < 0) break;
    const length = Number.parseInt(rest.subarray(0, space).toString('utf8'), 10);
    if (!Number.isFinite(length) || length <= space) break;
    const record = rest.subarray(space + 1, length - 1).toString('utf8');
    if (record.startsWith('path=')) return record.slice(5);
    rest = rest.subarray(length);
  }
  return undefined;
}

/**
 * @param {AsyncIterable<Buffer>} source
 * @param {(path: string, type: string, size: number) => boolean} wantContent whether the entry's bytes are needed
 * @returns {AsyncGenerator<{ path: string, type: string, size: number, content: Buffer | undefined, offset: number }>}
 */
export async function* readTar(source, wantContent) {
  const iterator = source[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let ended = false;
  let consumed = 0;
  const fill = async (bytes) => {
    while (pending.length < bytes && !ended) {
      const next = await iterator.next();
      if (next.done) ended = true;
      else pending = pending.length === 0 ? next.value : Buffer.concat([pending, next.value]);
    }
    return pending.length >= bytes;
  };
  const take = async (bytes) => {
    if (!(await fill(bytes))) throw new Error('tar: unexpected end of stream');
    const out = pending.subarray(0, bytes);
    pending = pending.subarray(bytes);
    consumed += bytes;
    return out;
  };
  const skip = async (bytes) => {
    let left = bytes;
    while (left > 0) {
      if (pending.length === 0 && !(await fill(1))) throw new Error('tar: unexpected end of stream');
      const n = Math.min(left, pending.length);
      pending = pending.subarray(n);
      left -= n;
      consumed += n;
    }
  };
  let longName;
  for (;;) {
    if (!(await fill(BLOCK))) return;
    const header = await take(BLOCK);
    if (header.every((b) => b === 0)) continue;
    const type = String.fromCharCode(header[156] === 0 ? 0x30 : header[156]);
    const size = octal(header, 124, 12);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'L' || type === 'x') {
      const body = (await take(padded)).subarray(0, size);
      if (type === 'L') longName = field(body, 0, body.length);
      else longName = paxPath(body) ?? longName;
      continue;
    }
    if (type === 'g') {
      await skip(padded);
      continue;
    }
    const prefix = field(header, 345, 155);
    const name = longName ?? (prefix === '' ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`);
    longName = undefined;
    const offset = consumed;
    let content;
    if ((type === '0' || type === '7') && wantContent(name, type, size)) {
      content = Buffer.from((await take(padded)).subarray(0, size));
    } else {
      await skip(padded);
    }
    yield { path: name, type, size, content, offset };
  }
}
