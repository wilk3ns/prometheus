/**
 * The layers of an image, one summary each (`prod-image-rules.mjs` `newLayerSummary`), for the `layer-residue` rule. `docker export` shows only the merged filesystem; `docker save` carries every layer
 * as it was built, so a key that one instruction added and a later one deleted is still there to read. `docker save` writes either an OCI layout (the containerd image store: the layers are gzip blobs)
 * or the classic archive (`<id>/layer.tar`); `manifest.json` lists the layers in order in both, and each is sniffed for gzip. The archive goes to a temporary file (named with the check's prefix,
 * removed by that exact path) so the layers can be read one at a time by their offset.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, createReadStream, openSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import { MAX_SCANNED_BYTES, addLayerEntry, needsContent, newLayerSummary } from './prod-image-rules.mjs';
import { readTar } from './tar-stream.mjs';

const isGzip = (file, offset) => {
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(2);
    readSync(fd, head, 0, 2, offset);
    return head[0] === 0x1f && head[1] === 0x8b;
  } finally {
    closeSync(fd);
  }
};

/** How many layers at the start of `own` are the pinned base's (the same diff ids in the same order): those are not ours and are not read. */
export function sharedLayerCount(base, own) {
  let n = 0;
  while (n < base.length && n < own.length && base[n] === own[n]) n += 1;
  return n;
}

/**
 * @param {{ image: string, role: string, skip: number, prefix: string }} options `skip` leading layers (the base's) are left out.
 * @returns the summaries of the remaining layers, in order.
 */
export async function readImageLayers({ image, role, skip, prefix }) {
  const archive = join(tmpdir(), `${prefix}-${process.pid}-layers.tar`);
  const saved = spawnSync('docker', ['save', '-o', archive, image], { encoding: 'utf8' });
  if (saved.status !== 0) throw new Error(`docker save ${image}: ${saved.stderr.trim()}`);
  try {
    const where = new Map();
    let manifest;
    for await (const entry of readTar(createReadStream(archive), (path) => path === 'manifest.json')) {
      where.set(entry.path, { offset: entry.offset, size: entry.size });
      if (entry.path === 'manifest.json') manifest = JSON.parse(entry.content.toString('utf8'));
    }
    const listed = manifest?.[0]?.Layers;
    if (!Array.isArray(listed)) throw new Error(`docker save ${image}: manifest.json lists no layers`);
    const summaries = [];
    for (const path of listed.slice(skip)) {
      const place = where.get(path);
      if (place === undefined) throw new Error(`docker save ${image}: layer ${path} is not in the archive`);
      const raw = createReadStream(archive, { start: place.offset, end: place.offset + place.size - 1 });
      const stream = isGzip(archive, place.offset) ? raw.pipe(createGunzip()) : raw;
      const summary = newLayerSummary();
      for await (const entry of readTar(
        stream,
        (name, _type, size) => needsContent(name) && size <= MAX_SCANNED_BYTES,
      ))
        addLayerEntry(summary, { role, ...entry });
      summaries.push(summary);
    }
    return summaries;
  } finally {
    rmSync(archive, { force: true });
  }
}
