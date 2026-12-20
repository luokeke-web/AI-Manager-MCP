import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { assert } from './spec.ts';

// The caller checks every path component and the project boundary on every use.
// Only a single synchronous check pass may share these entries. Never retain them
// in the room, in SQLite, or across two sides of a verification barrier.
export type CheckPass = Map<string, { stat: BigIntStats; hash: string }>;
function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && b.isFile();
}
export function fileDigest(file: string, stat: BigIntStats, pass?: CheckPass) {
  assert(stat.isFile() && stat.size <= 32n * 1024n * 1024n, '仅支持不超过 32 MiB 的普通文件');
  const previous = pass?.get(file);
  if (previous && same(previous.stat, stat)) return previous.hash;
  const fd = openSync(file, 'r');
  try {
    const stable = () => assert(same(stat, fstatSync(fd, { bigint: true })), '读取期间文件已变化');
    stable();
    const sha = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, Number(stat.size)));
    let remaining = Number(stat.size);
    while (remaining > 0) {
      const bytes = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      assert(bytes > 0, '读取期间文件已截短');
      sha.update(buffer.subarray(0, bytes));
      remaining -= bytes;
    }
    stable();
    const hash = sha.digest('hex');
    pass?.set(file, { stat, hash });
    return hash;
  } finally { closeSync(fd); }
}
