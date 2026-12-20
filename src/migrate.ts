import {DatabaseSync} from 'node:sqlite';
import {join,dirname} from 'node:path';
import {mkdirSync,lstatSync,openSync,closeSync,unlinkSync} from 'node:fs';
import {loadDrafts} from './room-state.ts';
import {assert} from './spec.ts';

// Offline transfer of a self-contained database. No importing handoff capabilities or replaying jobs.
function inspect(db:DatabaseSync){
  assert(db.prepare('PRAGMA quick_check').get()?.quick_check==='ok','数据库校验失败');
  const names=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name));
  assert(['jobs','events','daemon','daemon_runtime'].every(t=>names.has(t)),'不是本程序的数据库');
  assert(!db.prepare("SELECT 1 FROM jobs WHERE status IN ('queued','running') LIMIT 1").get(),'请先核对在途和排队任务');
  assert(!db.prepare('SELECT 1 FROM daemon WHERE until_ms>?').get(Date.now()),'请先停止后台并等待退出');
  if(names.has('rooms')){
    for(const {id,state} of db.prepare('SELECT id,state FROM rooms').iterate()){

      const r=JSON.parse(String(state));
      if(r.work?.versions?.some((v:any)=>v.content===undefined)){
        assert(names.has('room_drafts'),'缺少工单草稿表');
        loadDrafts(db,String(id),r.work);
      }
      if(!r.closed)assert(!r.transfer&&!r.entries.some((e:any)=>e.state==='running')&&
        !r.swarm?.tasks.some((t:any)=>t.state==='running')&&!r.swarm?.slots.some((s:any)=>s.pending||s.state!=='closed'),
        '请先结束认领、领取或撤回交接，并回收协作成员');
    }
  }
}
export function migrate(action:'backup'|'restore',home:string,file:string){
  const dbPath=join(home,'manager.sqlite');
  const [source,destination]=action==='backup'?[dbPath,file]:[file,dbPath];
  assert(lstatSync(source,{throwIfNoEntry:false})?.isFile(),'找不到独立数据库文件');
  assert(['','-shm','-wal','-journal'].every(s=>!lstatSync(destination+s,{throwIfNoEntry:false})),'目标已存在，不覆盖已有数据');
  mkdirSync(dirname(destination),{recursive:true,mode:0o700});
  const db=new DatabaseSync(source,{readOnly:true});
  let created=false;
  try{
    db.exec('PRAGMA trusted_schema=OFF');inspect(db);
    closeSync(openSync(destination,'wx',0o600));created=true;
    db.prepare('VACUUM INTO ?').run(destination);
    const copy=new DatabaseSync(destination);
    try{
      copy.exec('PRAGMA trusted_schema=OFF');inspect(copy);
      copy.exec('DELETE FROM daemon;DELETE FROM daemon_runtime;PRAGMA journal_mode=DELETE');
    }finally{copy.close();}
    return {action,verified:true,destination};
  }catch(e){if(created)unlinkSync(destination);throw e;}finally{db.close();}
}
