import type { DatabaseSync } from 'node:sqlite';
import type { Work } from './work.ts';
import { assert, digest } from './spec.ts';

// Keep the room, current outputs, ownership and revision format intact. Only old
// draft bodies are moved. Blob identity is scoped to one room, never shared across tickets.
export const draftSchema = `CREATE TABLE IF NOT EXISTS room_drafts(
  room TEXT NOT NULL, hash TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(room,hash)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS participants_by_room ON participants(room,member);
  CREATE INDEX IF NOT EXISTS pending_transfers ON rooms(json_extract(state,'$.transfer.resumeFrom'),json_extract(state,'$.transfer.expires'))
    WHERE json_extract(state,'$.transfer.resumeFrom') IS NOT NULL;`;
export function storeDrafts(db: DatabaseSync, id: string, w?: Work) {
  const drafts = w?.versions;
  if (!drafts?.some((v) => v.content !== undefined)) return;
  const put = db.prepare('INSERT OR IGNORE INTO room_drafts(room,hash,content) VALUES(?,?,?)');
  for (const v of drafts) {
    if (v.content === undefined) continue;
    assert(digest(v.content) === v.hash, '草稿内容与原摘要不符');
    put.run(id, v.hash, v.content);
    delete v.content;
  }
  // Same 48-snapshot retention as before, including repeated edits back to the same value.
  db.prepare('DELETE FROM room_drafts WHERE room=? AND hash NOT IN (SELECT value FROM json_each(?))').run(
    id,
    JSON.stringify(drafts.map((v) => v.hash)),
  );
}
export function loadDrafts(db: DatabaseSync, id: string, w?: Work) {
  if (!w?.versions) return;
  const rows = new Map(
    db
      .prepare('SELECT hash,content FROM room_drafts WHERE room=?')
      .all(id)
      .map((r) => [String(r.hash), String(r.content)]),
  );
  return w.versions.map((v) => {
    const content = v.content ?? rows.get(v.hash);
    assert(content !== undefined && digest(content) === v.hash, '历史草稿缺失或摘要不符，请核对备份');
    return { ...v, content };
  });
}
