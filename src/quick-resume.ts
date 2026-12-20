import { lstatSync } from 'node:fs';
import { localDirectory as resolveLocal } from './source-core.mjs';
import { join } from 'node:path';
import { assert, digest } from './spec.ts';
import type { Store } from './store.ts';

export const localDirectory: (path: unknown) => string = resolveLocal;

export function inlineRoom(request:any){
  if(!request || !Object.hasOwn(request,'room'))return;
  assert(typeof request.room==='string'&&/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(request.room)&&request.project===undefined&&request.workspace===undefined&&!request.resumeFrom,'无目录交接仅接受指定任务编号');
  return request.room as string;
}
export const transferPath = (store: Store, project: string) => join(store.dir, `transfer-${digest(project)}.json`);

// Only a handoff explicitly addressed to this workspace may be picked up here.
// Never fall back to the most recent handoff on the machine.
export function quickProject(store: Store, request: any, now: number) {
  assert(request && typeof request === 'object' && !Array.isArray(request) &&
    Object.keys(request).every(k => ['project', 'workspace', 'estimate'].includes(k)) &&
    (('project' in request) !== ('workspace' in request)), '请只指定 project 或 workspace，可附 estimate');
  if ('project' in request) return localDirectory(request.project);
  const workspace = localDirectory(request.workspace);
  const targets = store.db.prepare(`SELECT json_extract(state,'$.project') AS project FROM rooms
    WHERE json_extract(state,'$.transfer.resumeFrom') = ? AND json_extract(state,'$.transfer.expires') > ? LIMIT 2`)
    .all(workspace, now);
  if (!targets.length) return workspace;
  assert(targets.length === 1 && !lstatSync(transferPath(store, workspace), { throwIfNoEntry: false }),
    '工作区有多个待领交接，请明确指定原项目');
  return localDirectory(targets[0].project);
}
