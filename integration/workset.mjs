// One instance per task. Importing this module never starts a command, requests a
// model, reads a project, claims a ticket or opens the manager database for writing.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectSections, localDirectory, readSource } from '../src/source-core.mjs';
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

export function workset({ project, sections }) {
  if (typeof project !== 'string' || !Array.isArray(sections) || sections.some((s) => !s || 'ifKey' in s))
    throw Error('需要项目及分区计划，回读键由当前工作集保管');
  const plan = structuredClone(sections);
  let held = new Map();
  // Notes are user/agent decisions, NOT evidence. They live only as long as this
  // instance and are never sent to the CLI. Downstream stages depend on earlier ones.
  const stages = ['analysis', 'design', 'implementation'];
  const marks = [];
  let testPlan;
  function forget() {
    held.clear();
    marks.length = 0;
    testPlan = undefined;
  }
  function checkpoint(stage, ids, note) {
    const i = stages.indexOf(stage);
    if (i < 0 || i > marks.length || !Array.isArray(ids) || !ids.length || ids.length > plan.length ||
      new Set(ids).size !== ids.length || ![...ids].every((id) => held.has(id)) ||
      typeof note !== 'string' || !note.trim() || Buffer.byteLength(note) > 2048)
      throw Error('请按阶段提供完整读取过的分区和不超过 2048 字节的工作摘要');
    marks.length = i;
    marks.push({stage, note, keys: ids.map((id) => [id, held.get(id).key])});
  }
  /** @param {{restore?: string[], full?: boolean, flow?: boolean, sourcesOnly?: boolean}} [options] */
  function run(mode, tests, options = {}, pinned = false) {
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
      !Object.entries(options).every(([k,v]) => k === 'restore'
        ? Array.isArray(v) && v.length > 0 && v.length <= plan.length && new Set(v).size === v.length &&
          v.every((id) => plan.some((s) => s.id === id))
        : (k === 'full' || (mode === 'context' && ['flow','sourcesOnly'].includes(k))) && typeof v === 'boolean') ||
        (options.sourcesOnly && options.flow))
      throw Error('工作集选项无效');
    try { return readBatch(mode, tests, options, pinned); }
    catch (error) { forget(); throw error; }
  }
  function readBatch(mode, tests, options, pinned) {
    // After context compaction, recover just the requested slice and all its
    // prerequisites. New changes are always included, even outside this slice.
    const restore = new Set(options.restore);
    for (const s of [...plan].reverse()) {
      if (restore.has(s.id)) for (const parent of s.dependsOn ?? []) restore.add(parent);
    }
    const request = { project, sections: plan.map((s) => ({ ...s, ifKey: held.get(s.id)?.key })),
      ...(mode === 'context' ? { git: false, flow: options.flow } : { tests, ...(pinned ? {requireUnchanged: true} : {}) }) };
    const input = JSON.stringify(request);
    if (Buffer.byteLength(input) > 65536) throw Error('工作集输入超过 64 KiB');
    let data;
    if (mode === 'context' && options.sourcesOnly) {
      // Same wire format and guards as the CLI. No subprocess or database access.
      // Only memoize file contents within this read; never trust mtime or size.
      const { project: root, sections } = JSON.parse(input);
      const files = new Map();
      const result = inspectSections(localDirectory(root), sections, (dir, path) => {
        if (!files.has(path)) files.set(path, readSource(dir, path));
        return files.get(path);
      });
      data = { filesRead: files.size, sections: result };
    } else {
      const r = spawnSync('node', [cli, mode, '-'], { input, encoding: 'utf8', windowsHide: true,
        timeout: mode === 'verify' ? 130000 : 15000, maxBuffer: 256 * 1024 });
      try { if (!r.error) data = JSON.parse(r.stdout); } catch { /* no raw stderr */ }
      if (r.status === 1 && data?.stale === true && data.ok === false) { forget(); return data; }
      const expected = mode === 'verify' ? (data?.ok === true ? 0 : data?.ok === false ? 1 : -1) : 0;
      if (r.status !== expected || !Array.isArray(data?.sections) || data.sections.length !== plan.length) {
        held.clear();
        throw Error('工作集未取得有效回执，请检查范围和文件；测试状态未知时先核实，不自动重试');
      }
    }
    const next = new Map();
    const views = data.sections.map((item, i) => {
      const { id } = plan[i];
      const view = item.unchanged ? held.get(id) : item;
      if (!view || item.id !== id || !Array.isArray(view.results)) throw Error('分区版本不匹配，请重新读取');
      if (view.key) next.set(id, view);
      if (!options.full && !restore.has(id) && item.unchanged) return { id, unchanged: true };
      const { key, ...visible } = view;
      return structuredClone(visible);
    });
    held = next;
    const changed = marks.findIndex((m) => m.keys.some(([id,key]) => held.get(id)?.key !== key));
    if (changed >= 0) marks.length = changed;
    if (mode === 'verify') {
      testPlan = [...new Set(tests)];
      if (data.ok !== true && marks.length === stages.length) marks.pop();
    }
    return { ...data, sections: views };
  }
  return Object.freeze({
    read: (options) => run('context', undefined, options),
    verify: (tests, options) => run('verify', tests, options),
    checkpoint,
    recoverAndVerify(tests, options) {
      const covered = new Set(marks.flatMap((mark) => mark.keys.map(([id]) => id)));
      if (marks.length !== stages.length || held.size !== plan.length || covered.size !== plan.length ||
          !Array.isArray(tests) || !tests.length ||
          tests.length > 64 || ![...tests].every((f) => typeof f === 'string' &&
            plan.some((s) => s.queries.some((q) => q.path === f))))
        throw Error('须有完整的三阶段摘要、分区回执，并明确指定分区内的测试文件');
      const data = run('verify', [...tests], options, true);
      return { ...data, notes: marks.map(({stage, note}) => ({stage, note})),
        next: stages[marks.length] ?? (data.ok ? 'review' : 'verify'), verificationRequired: data.ok !== true };
    },
    recover(options) {
      const data = run('context', undefined, options);
      return { ...data, notes: marks.map(({stage, note}) => ({stage, note})),
        next: stages[marks.length] ?? 'verify', verificationRequired: true,
        ...(testPlan ? { lastTests: [...testPlan] } : {}) };
    },
    forget,
  });
}
