// Plain JS avoids loading a second TypeScript parser into the vocabulary worker.
import { parentPort } from 'node:worker_threads';
import { get_encoding, get_encoding_name_for_model } from 'tiktoken';
import { createHash } from 'node:crypto';

/** @type {ReturnType<typeof get_encoding> | undefined} */
let codec;
/** @type {import('tiktoken').TiktokenEncoding | undefined} */
let encoding;
// Only mapped receipts may bypass this worker. Keep estimates local to the
// selected vocabulary, never upgrading an estimate to a mapped result.
const estimates = new Map();
parentPort.on('message', ({ model, texts }) => {
  let mapped = false;
  /** @type {import('tiktoken').TiktokenEncoding} */
  let name = 'o200k_base';
  if (model) {
    try { name = get_encoding_name_for_model(model); mapped = true; }
    catch { /* Unlisted models use an explicitly labelled estimate. */ }
  }
  if (!codec || encoding !== name) {
    codec?.free();
    codec = get_encoding(name);
    encoding = name;
    estimates.clear();
  }
  const counts = texts.map((text) => {
    if (mapped) return codec.encode_ordinary(text).length;
    const key = createHash('sha256').update(text, 'utf16le').digest('hex');
    if (estimates.has(key)) return estimates.get(key);
    const n = codec.encode_ordinary(text).length;
    if (estimates.size >= 512) estimates.delete(estimates.keys().next().value);
    estimates.set(key, n);
    return n;
  });
  parentPort.postMessage({ encoding, mapped, counts });
});
