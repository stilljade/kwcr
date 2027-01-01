import { gitBytes, gitLimit } from './git.js';

type Blob = { oid: string; size: number };
const overhead = 96;

async function readBatch(root: string, batch: Map<string, number>, signal?: AbortSignal) {
  const input = [...batch.keys()].join('\n') + '\n';
  const output = await gitBytes(root, ['cat-file', '--batch'], signal, false, { input, maxBuffer: gitLimit + overhead });
  const blobs = new Map<string, Buffer>();
  let offset = 0;
  for (const [oid, size] of batch) {
    const newline = output.indexOf(10, offset);
    if (newline < 0) throw new Error('Incomplete Git blob header');
    const header = output.toString('utf8', offset, newline);
    offset = newline + 1;
    if (header === oid + ' missing') continue;
    if (header !== oid + ' blob ' + size || output[offset + size] !== 10) throw new Error('Invalid Git blob frame');
    blobs.set(oid, output.subarray(offset, offset + size));
    offset += size + 1;
  }
  if (offset !== output.length) throw new Error('Unexpected Git blob data');
  return blobs;
}

export async function* blobBatches<T>(root: string, items: Iterable<T>, select: (item: T) => Blob[], signal?: AbortSignal) {
  let group: T[] = [], batch = new Map<string, number>(), bytes = 0;
  async function flush() {
    let data = new Map<string, Buffer>();
    if (batch.size) {
      try { data = await readBatch(root, batch, signal); }
      catch { signal?.throwIfAborted(); }
    }
    return { group, data };
  }
  for (const item of items) {
    signal?.throwIfAborted();
    const blobs = select(item);
    const cost = blobs.reduce((sum, blob) => sum + blob.size + overhead, 0);
    if (group.length && (group.length >= 512 || bytes + cost > gitLimit)) {
      yield await flush();
      group = [];
      batch = new Map();
      bytes = 0;
    }
    group.push(item);
    for (const { oid, size } of blobs) {
      if (size > gitLimit || batch.has(oid) || bytes + size + overhead > gitLimit + overhead) continue;
      batch.set(oid, size);
      bytes += size + overhead;
    }
  }
  if (group.length) yield await flush();
}
