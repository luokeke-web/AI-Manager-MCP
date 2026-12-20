import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { inlineRoom,localDirectory, quickProject, transferPath } from './quick-resume.ts';
import {handoffReview,refresh} from './knowledge.ts';
import {blocked,progress} from './work.ts';
import { resumeLead, type Room } from './team-board.ts';
import { assert, digest } from './spec.ts';
import type { Store } from './store.ts';
import { balance, settle, tokenLimit } from './budget.ts';
import { delta, type Sample } from './local-meter.ts';

// Explicit, local CLI only. MCP cannot claim a room by project name. The transfer file
// contains a single-use nonce, never the source or destination leader ticket.
export function transfer(store: Store, action: 'handoff' | 'resume' | 'withdraw' | 'quick', request: any, sample?: Sample) {
  const { db } = store;
  const pending = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rooms'").get();
  assert(pending, '本机没有可领取的交接');
  const put = db.prepare('UPDATE rooms SET state=? WHERE id=?');
  assert(['handoff','resume','withdraw','quick'].includes(action), '无效交接操作');
  const roomId=inlineRoom(request);
  if (action !== 'resume' && action !== 'quick') {
    const project = roomId?'':localDirectory(request?.project);
    const file = transferPath(store,roomId?'work:'+roomId:project);
    const now = Date.now();
    assert(typeof request.ticket === 'string', '需要原组长票据');
    return store.tx(() => {
      const row = db.prepare(`SELECT r.id,r.state FROM rooms r JOIN participants p ON r.id=p.room
        WHERE p.member='lead' AND p.ticket=?`).get(digest(request.ticket));
      assert(row, '原组长票据无效');
      const room: Room = JSON.parse(String(row.state));
      assert(!roomId || (room.work && row.id===roomId),'无目录任务编号不匹配');
      assert(room.project === project && !room.closed && room.checkpoint, '请先为本项目的未完成任务保存交接摘要');
      if (action === 'withdraw') {
        assert(room.transfer, '该工单没有待领交接');
        const exists = lstatSync(file, { throwIfNoEntry: false });
        if (exists) {
          const token = readTransfer(file);
          assert(token.room === row.id && digest(token.nonce) === room.transfer.hash, '交接不匹配');
        }
        delete room.transfer;
        put.run(JSON.stringify(room), row.id);
        if (exists) unlinkSync(file);
        return { state: 'withdrawn' };
      }
      assert(!room.transfer, '本单已交接');
      assert(!room.entries.some(e => e.topic === 'work.lead' && e.state === 'passed'), '已完成的组长任务不再转交');
      const lead = room.entries.find(e => e.topic === 'work.lead' && e.owner === 'lead' && e.state === 'running');
      if (lead) {
        assert(lead.lease === request.lease && lead.until! > now, '交接在途组长任务需本人有效租约');
        settle(room.ledger, lead.lease!, lead.baseline ? delta(lead.baseline, sample) : undefined);
        room.entries = room.entries.filter(e => e !== lead);
      }
      assert(!room.entries.some(e => e.state === 'running') && !room.swarm?.tasks.some(t => t.state === 'running') &&
        !room.swarm?.slots.some(w => w.pending || w.state !== 'closed'), '先结束认领并核对所有代理已回收');
      assert(!room.swarm?.accepted && !room.swarm?.aborted, '已验收或中止的任务不可交接');
      const expires = now + 24 * 3600_000;
      const nonce = randomUUID();
      const resumeFrom = request.resumeFrom === undefined ? undefined : localDirectory(request.resumeFrom);
      room.transfer = { hash: digest(nonce), expires, resumeFrom: resumeFrom === project ? undefined : resumeFrom };
      put.run(JSON.stringify(room), row.id);
      try { writeFileSync(file, JSON.stringify({ room: row.id, nonce }), { flag: 'wx', mode: 0o600 }); }
      catch { throw Error('无法创建本机交接，检查是否已有待领交接'); }
      return { state: 'ready', expires, remaining: balance(room.ledger, room.limit).remaining };
    });
  }
  return store.tx(() => {
    const now = Date.now();
    const quick = action === 'quick';
    if(roomId)assert(Object.keys(request).every(k=>['room','estimate'].includes(k)),'无目录续办只传任务编号和可选预留');
    const project = roomId?'':quick ? quickProject(store, request, now) : localDirectory(request?.project);
    const file = transferPath(store,roomId?'work:'+roomId:project);
    const token = readTransfer(file);
    assert(!roomId || token.room===roomId,'无目录任务编号不匹配');
    const row = db.prepare('SELECT state FROM rooms WHERE id=?').get(token.room);
    assert(row, '交接已失效');
    const room: Room = JSON.parse(String(row.state));
    assert(room.project === project && !room.closed && room.checkpoint && room.transfer &&
      room.transfer.expires > now && room.transfer.hash === digest(token.nonce), '交接已过期或不属于本项目');
    if (quick && request.workspace !== undefined) {
      const workspace = localDirectory(request.workspace);
      assert(project === workspace || room.transfer.resumeFrom === workspace, '交接与当前工作区不一致');
    }
    if(room.work)refresh(db,room.work);
    // The next chat can have a different native tool catalog and cannot own the previous agents.
    if(room.swarm){
      if(room.swarm.hostModels)room.swarm.refreshHost=true;
      delete room.swarm.hostModels;
      for(const slot of room.swarm.slots){delete slot.agentId;delete slot.actual;}
    }
    const checkpoint = handoffReview(room);
    if(room.work&&checkpoint.recheck){
      const c=room.control??={events:[]};
      const note='交接文件、任务内容、运行环境或知识依据需重新核实后恢复';
      c.pause??=note;
      c.events.push({op:'recheck',note,at:now});
      // Refreshing a checkpoint cannot re-certify observations of the old environment.
      // The execution plan participates in outputDigest, including for older rooms.
      Object.assign(room.work.plan,{recheckId:digest(randomUUID())});
      for(const e of room.entries)if(e.state==='passed'&&room.topics.some(t=>t.kind==='check'&&t.id===e.topic))e.state='stale';
      for(const t of room.swarm?.tasks??[])if(t.kind==='verify'&&t.state==='passed')t.state='stale';
    }
    const ticket = randomUUID();
    assert(db.prepare("UPDATE participants SET ticket=? WHERE room=? AND member='lead'")
      .run(digest(ticket), token.room).changes === 1, '原组长状态不正确');
    delete room.transfer;
    // The previous work summary stays in the checkpoint. A new lease is required to continue.
    room.entries = room.entries.filter(e => e.topic !== 'work.lead');
    const receipt = quick && !blocked(room) ? resumeLead(room, tokenLimit(request.estimate, 25_000), sample) : undefined;
    const tokens = balance(room.ledger, room.limit);
    put.run(JSON.stringify(room), token.room);
    unlinkSync(file);
    const mode = room.swarm ? 'swarm' : room.members.length > 1 ? 'team' : 'solo';
    if(blocked(room))return {state:'transferred',room:token.room,ticket,summary:{...(roomId?{room:roomId}:{project}),mode,claimed:false,checkpoint,control:progress(room)}};
    if (!receipt) return { state: 'resumed', room: token.room, ticket, checkpoint, remaining: tokens.remaining, mode };
    // Only summary is for display. The caller keeps ticket and lease in memory for subsequent work.
    const { claim, brief } = receipt;
    const { paths, ...snapshot } = checkpoint;
    const { attention, moreAttention, runningChecks, checks, ...swarm } = brief;
    return { state: 'resumed', room: token.room, ticket, claim, summary: {
      ...(roomId?{room:roomId}:{project}), mode, claimed: true, metering: claim.metering, checkpoint: { ...snapshot, files: paths.length },
      remaining: tokens.remaining, reserved: tokens.reserved, runningChecks, attention,
      ...(moreAttention ? { moreAttention } : {}), ...(checks > 1 ? { checks } : {}),
      ...(room.swarm ? swarm : room.quality ? {quality:brief.quality} : {}),
    } };
  });
}
function readTransfer(file: string) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  assert(st && st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size < 512, '本项目没有有效的本机交接');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  assert(typeof parsed?.room === 'string' && typeof parsed.nonce === 'string', '本机交接记录损坏');
  return parsed;
}
