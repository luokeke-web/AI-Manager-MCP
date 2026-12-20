import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { assert, materialize } from './spec.ts';
import type { Store } from './store.ts';

// Generate a standard patch without touching the source project or its index.
export function exportPatch(store: Store, id: string) {
  const status = store.summary(id);
  assert(status.status === 'passed' && status.delivery, '未通过验收或版本已变更');
  const { spec, state } = store.get(id);
  const target = join(store.dir, 'exports');
  mkdirSync(target, { recursive: true });
  const dir = mkdtempSync(join(target, `${id}-`));
  materialize(join(dir, 'a'), spec.base);
  materialize(join(dir, 'b'), state.files);
  const diff = spawnSync(
    'git',
    [
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-index',
      '--no-ext-diff',
      '--no-textconv',
      '--no-prefix',
      '--binary',
      '--',
      'a',
      'b',
    ],
    { cwd: dir, windowsHide: true, maxBuffer: 3200000 },
  );
  assert(diff.status === 1 && diff.stdout.length > 0, '无法生成变更补丁');
  const path = join(dir, 'changes.patch');
  writeFileSync(path, diff.stdout, { flag: 'wx' });
  const check = spawnSync('git', ['apply', '--check', '--', path], { cwd: spec.project, windowsHide: true });
  assert(check.status === 0 && store.summary(id).status === 'passed', '补丁无法直接应用，请复核项目基线');
  return { path, revision: status.delivery.revision, project: spec.project };
}
