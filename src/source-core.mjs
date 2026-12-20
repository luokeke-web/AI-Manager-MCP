// Shared by the CLI and the persistent JS workspace. No database, environment,
// process creation or project code. Keep one set of path and byte-budget rules.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function assert(ok, msg) {
  if (!ok) throw new Error(msg);
}
export function text(s, limit = 8000) {
  return typeof s === 'string' && !!s.trim() && s.length <= limit;
}
export function field(name) {
  assert(
    text(name, 200) &&
      name
        .split('/')
        .every(
          (p) =>
            /^[\p{L}\p{N}_@][\p{L}\p{N}_.@+()-]*$/u.test(p) &&
            !p.endsWith('.') &&
            !/^(?:con|prn|aux|nul|com\d|lpt\d|node_modules|__proto__|constructor|prototype|secrets?|credentials?|auth|id_rsa)(?:\.|$)/i.test(
              p,
            ),
        ) &&
      !/\.(pem|key|p12|pfx|jks|sqlite|db|env|exe|dll|cmd|bat|lnk)$/i.test(name),
    `禁止的文件路径 ${name}`,
  );
  return name;
}
export function inside(parent, path) {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && !rel.startsWith('..');
}
export function readSource(project, name) {
  const file = join(project, field(name));
  let part = project;
  for (const bit of name.split('/')) {
    part = join(part, bit);
    const entry = lstatSync(part, { throwIfNoEntry: false });
    if (!entry) return undefined;
    assert(!entry.isSymbolicLink() && inside(project, realpathSync(part)), `拒绝链接 ${name}`);
  }
  const stat = lstatSync(file);
  assert(stat.isFile() && stat.size <= 120000, `需要小型文本文件 ${name}`);
  const raw = readFileSync(file);
  const value = raw.toString('utf8');
  assert(!value.includes('\0') && Buffer.from(value).equals(raw), `需要 UTF-8 ${name}`);
  return value;
}

export function localDirectory(path) {
  assert(typeof path === 'string' && isAbsolute(path) && !/^[/\\]{2}/.test(path), '需要当前本机项目绝对路径');
  const resolved = realpathSync(path);
  assert(!/^[/\\]{2}/.test(resolved) && lstatSync(resolved).isDirectory(), '需要本机项目目录');
  return resolved;
}


export function inspectQuery(q) {
  assert(q && typeof q === 'object' && !Array.isArray(q), '无效查询');
  const path = field(q.path);
  const { find, start, before = 0, after = 0 } = q;
  const contextual = q.before !== undefined || q.after !== undefined;
  assert(!contextual || (find !== undefined && [before,after].every(n => Number.isInteger(n) && n >= 0 && n < 50)),
    '仅按字面查找时可指定前后行数');
  const width = before + 1 + after;
  const { count = Math.min(10, Math.floor(50 / width)) } = q;
  assert((find === undefined ? Number.isSafeInteger(start) && start > 0 : text(find, 200) && start === undefined)
    && Number.isInteger(count) && count > 0 && count * width <= 50, '按字面查找或指定起始行，单项最多 50 行');
  return { path, find, start, before, after, count, contextual };
}

// Bounded literal searches. Never evaluate shell input or regular expressions.
export function inspectFiles(input, read = readSource) {
  assert(typeof input?.project === 'string' && isAbsolute(input.project) && !/^[/\\]{2}/.test(input.project), '项目路径无效');
  const project = realpathSync(input.project);
  const { queries, maxBytes = 6000 } = input;
  assert(Array.isArray(queries) && queries.length >= 1 && queries.length <= 24 && Number.isInteger(maxBytes) &&
    maxBytes >= 512 && maxBytes <= 24000, '需 1 到 24 项查询，输出上限为 512 至 24000 字节');
  const files = new Map();
  const results = [];
  const seen = new Set();
  const out = { results, truncated: false, total: queries.length };
  // Account for each fragment once, including JSON escaping, separators and the
  // one-byte difference between false and true. Keep the original cutoff order.
  const size = (value) => Buffer.byteLength(JSON.stringify(value));
  let used = size(out);
  const truncate = () => { if (!out.truncated) { out.truncated = true; used--; } };
  const append = (list, value) => {
    const bytes = size(value) + (list.length ? 1 : 0);
    if (used + bytes > maxBytes) { truncate(); return false; }
    used += bytes;
    list.push(value);
    return true;
  };
  for (const q of queries) {
    const { path, find, start, before, after, count, contextual } = inspectQuery(q);
    let file = files.get(path);
    if (!file) {
      const src = read(project, path)?.split(/\r?\n/);
      assert(src, '未找到指定文件');
      files.set(path, file = { src, matches: new Map() });
    }
    const { src, matches } = file;
    let rows = [];
    let hits = 0;
    if (find === undefined) {
      for (let i = start - 1; i < src.length && rows.length < count; i++) rows.push(i);
      hits = rows.length;
    } else {
      // Only 50 indices can ever be shown for one literal, even if a later
      // query asks for more than the first. Still count every match.
      const prior = matches.get(find);
      if (prior) ({ hits, rows } = prior);
      else {
        for (let i = 0; i < src.length; i++) {
          if (!src[i].includes(find)) continue;
          hits++;
          if (rows.length < 50) rows.push(i);
        }
        matches.set(find, { hits, rows });
      }
    }
    const selected = rows.slice(0, count);
    const item = { path, hits,
      ...(contextual ? { matches: selected.map(i => i+1) } : {}), lines: [] };
    if (!append(results,item)) break;
    if (hits > count) truncate();
    // Windows are ordered and bounded. Keep line identity across overlapping
    // windows and other queries; the original UTF-8 budget still applies.
    windows: for (const anchor of selected) {
      for (let i = Math.max(0, anchor-before); i <= Math.min(src.length-1, anchor+after); i++) {
        const key = path+'#'+i;
        if (seen.has(key)) continue;
        seen.add(key);
        if (src[i].length > 320) truncate();
        if (!append(item.lines,[i+1,src[i].slice(0,320)])) break windows;
      }
    }
  }
  return out;
}

// No server-side snapshot store. Each receipt commits to an entire explicitly
// selected read set, its view and its transitive prerequisites, not just a snippet.
export function inspectSections(project, sections, read = readSource) {
  assert(Array.isArray(sections) && sections.length > 0 && sections.length <= 12, '需要 1 到 12 个资料分区');
  const keys = new Map();
  const hashes = new Map();
  let count = 0, bytes = 0;
  return sections.map((s) => {
    assert(s && typeof s === 'object' && !Array.isArray(s) &&
      Object.keys(s).every((k) => ['id', 'queries', 'dependsOn', 'maxBytes', 'ifKey'].includes(k)), '分区字段无效');
    const { id, queries, dependsOn = [], maxBytes = Math.min(6000, Math.floor(24000 / sections.length)), ifKey } = s;
    assert(typeof id === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(id) && !keys.has(id), '分区编号无效或重复');
    assert(Array.isArray(dependsOn) && dependsOn.length < sections.length && new Set(dependsOn).size === dependsOn.length &&
      dependsOn.every((dep) => keys.has(dep)), '分区依赖仅可引用已列在前面的不同分区');
    assert(ifKey === undefined || (typeof ifKey === 'string' && /^[a-f0-9]{64}$/.test(ifKey)), '分区回读键无效');
    assert(Array.isArray(queries) && queries.length && (count += queries.length) <= 24 &&
      Number.isInteger(maxBytes) && maxBytes >= 512 && (bytes += maxBytes) <= 24000, '分区合计最多 24 项查询和 24000 字节');
    const files = new Set();
    for (const q of queries) {
      const { path } = inspectQuery(q);
      assert(Object.keys(q).every((k) => ['path', 'find', 'start', 'count', 'before', 'after'].includes(k)), '分区查询字段无效');
      files.add(path);
      if (!hashes.has(path)) {
        const source = read(project, path);
        assert(source !== undefined, '未找到指定分区文件');
        hashes.set(path, digest(source));
      }
    }
    const view = inspectFiles({ project, queries, maxBytes }, read);
    const parents = dependsOn.map((dep) => keys.get(dep));
    // Never issue a reusable receipt for partial context, including a truncated ancestor.
    const key = view.truncated || parents.includes(null) ? null : digest(['section-v1', project, id,
      queries, maxBytes, parents, [...files].map((path) => [path, hashes.get(path)]), view]);
    keys.set(id, key);
    return key && ifKey === key ? { id, unchanged: true } : { id, key, ...view };
  });
}
