import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { assert, data, digest, field, readSource, root } from './spec.ts';
import { localDirectory } from './quick-resume.ts';
import { inspectFiles } from './inspect.ts';
import { inspectSections } from './sections.ts';
import { localPerformance } from './performance.ts';
import { readManager, report } from './usage-report.ts';
import { configure } from './global.ts';
import pkg from '../package.json' with { type: 'json' };

// Report counts only. Do not discover a parent repository or run its optional hooks.
function gitSummary(project: string) {
  const meta = lstatSync(join(project,'.git'),{throwIfNoEntry:false});
  if (!meta) return {state:'no-root'};
  if (!meta.isFile() && !meta.isDirectory()) return {state:'unavailable'};
  const r = spawnSync('git',['--no-optional-locks','-C',project,'-c','core.fsmonitor=false','status',
    '--porcelain=v1','-z','--no-renames','--ignore-submodules=all','--untracked-files=normal'],
    {cwd:root, windowsHide:true,timeout:4000,maxBuffer:1024*1024,encoding:'utf8',
      env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,
        GIT_TERMINAL_PROMPT:'0',GIT_CEILING_DIRECTORIES:project}});
  if (r.status!==0 || r.error) return {state:'unavailable'};
  let staged=0,unstaged=0,untracked=0,conflicts=0;
  for (const entry of r.stdout.split('\0')) {
    if (!entry) continue;
    const code=entry.slice(0,2);
    if (code==='??') untracked++;
    else if (/U|AA|DD/.test(code)) conflicts++;
    else { if (entry[0]!==' ') staged++; if (entry[1]!==' ') unstaged++; }
  }
  return {state:'ok',staged,unstaged,untracked,conflicts};
}
function projectJobs(project:string) {
  try {
    return readManager(data,db=>{
      const row=db.prepare(`SELECT count(*) AS total,
        count(*) FILTER (WHERE status IN ('running','queued')) AS active,
        count(*) FILTER (WHERE status='blocked') AS blocked FROM jobs WHERE json_extract(spec,'$.project')=?`).get(project);
      const worker=db.prepare(`SELECT d.until_ms,d.stop,r.manager FROM daemon d LEFT JOIN daemon_runtime r
        ON d.id=r.id AND d.pid=r.pid WHERE d.id=1`).get();
      return {jobs:row,worker:{heartbeat:!!worker && !worker.stop && Number(worker.until_ms)>Date.now(),version:worker?.manager??null}};
    });
  } catch { return {jobs:null,worker:null}; }
}
function runtime() {
  let integration: boolean|null=null;
  try {
    const s=configure('status');
    integration=!!(s.registered && !s.override && s.active && Object.values(s.active).every(Boolean) && s.version===pkg.version);
  } catch { /* An unrelated configuration error must not abort source inspection. */ }
  return {node:process.version,manager:pkg.version,integration};
}

// Only explicit local test files, never a free-form command, auto-discovered tests or MCP input.
export function verify(project:string, paths:unknown, read = readSource, measure=false) {
  assert(Array.isArray(paths) && paths.length>0 && paths.length<=64,'请明确指定 1 至 64 个 Node 测试文件');
  const tests = [...new Set(paths.map(f=>field(f)))];
  for (const f of tests) {
    assert(/\.(test|spec)\.[cm]?[jt]s$/.test(f) && read(project,f)!==undefined, '需要已有的 Node 测试文件');
  }
  const env={...process.env};
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const reporter=new URL(measure?'./measure.mjs':'./test-summary.mjs',import.meta.url);
  delete env.AIM_TEST_METRICS;
  if(measure)env.AIM_TEST_METRICS=randomUUID();
  const started=performance.now();
  const run=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',...(measure?['--import='+reporter.href]:[]),'--test',
    `--test-reporter=${reporter.href}`,'--test-timeout=60000',...tests],
    {cwd:project,env,windowsHide:true,timeout:120000,maxBuffer:256*1024,encoding:'utf8'});
  const info={files:tests.length,deduplicated:paths.length-tests.length,durationMs:Math.round(performance.now()-started)};
  let result;
  try { result=JSON.parse(run.stdout); } catch { /* Invalid output never constitutes a pass. */ }
  if (!result || run.error) return {...info,ok:false,reason:'测试未返回完整汇总或运行超限'};
  const ok=run.status===0 && result.passed>0 && result.failed===0 && result.cancelled===0 && !result.failures.length;
  return {...info,ok,...result};
}
export function batch(cmd:'context'|'diagnose'|'verify', input:any) {
  const allowed=cmd==='verify' ? ['project','tests','sections','requireUnchanged']
    : ['project','queries','maxBytes','paths','git','perf','compact','ifInspect','sections','flow','rounds'];
  assert(input && typeof input==='object' && Object.keys(input).every(k=>allowed.includes(k)), '不支持的批量参数');
  const project=localDirectory(input.project);
  if (input.requireUnchanged !== undefined)
    assert(cmd==='verify' && input.requireUnchanged === true && input.sections !== undefined,
      '恢复验证须指定分区并要求回读一致');
  if (cmd==='verify' && input.sections===undefined) return verify(project,input.tests);
  assert(input.rounds===undefined || (input.rounds===true && !input.flow && input.perf===undefined),'往返诊断不与 flow 或 perf 重复采集');
  assert(input.flow===undefined || typeof input.flow==='boolean','flow 必须为布尔值');
  assert(input.sections===undefined || (input.queries===undefined && input.maxBytes===undefined && input.ifInspect===undefined),
    '分区与原有整体查询不能混用');
  const {paths=[],git=true,queries,perf,compact,ifInspect}=input;
  assert(compact===undefined || typeof compact==='boolean','摘要标志无效');
  assert(ifInspect===undefined || (compact===true && queries!==undefined && typeof ifInspect==='string' && /^[a-f0-9]{64}$/.test(ifInspect)),
    '条件回读需查询、compact=true 和上次 inspectKey');
  assert(Array.isArray(paths) && paths.length<=24 && typeof git==='boolean','最多 24 个文件，git 为布尔值');
  assert(perf===undefined || (perf && typeof perf==='object' && !Array.isArray(perf) &&
    Object.keys(perf).every(k=>['ready','remainingRequests'].includes(k))),'只可附带本聊天费用分析');
  const files=new Map<string,string|undefined>();
  const read=(dir:string,name:string) => {
    if (!files.has(name)) files.set(name,readSource(dir,name));
    return files.get(name);
  };
  const sections=input.sections===undefined ? undefined : inspectSections(project,input.sections,read);
  if (cmd==='verify') {
    // Inspect and validate the full declared set BEFORE executing any explicit tests.
    // Never attach a passing result or old snippets to a changed snapshot.
    if (input.requireUnchanged) {
      assert(Array.isArray(input.tests) && input.tests.length && input.tests.every((f: unknown) =>
        typeof f === 'string' && files.has(f)), '恢复验证须把每个测试文件也纳入回读分区');
      if (!sections?.length || sections.some((section) => !('unchanged' in section && section.unchanged)))
        return { ok:false,stale:true,executed:false,reason:'恢复前分区已变或无完整回执，未执行测试' };
    }
    const result=verify(project,input.tests,read);
    try {
      if (localDirectory(input.project)===project && [...files].every(([name,source])=>readSource(project,name)===source))
        return {...result,...projectJobs(project),sections,filesRead:files.size};
    } catch { /* Deleted, replaced, invalid or inaccessible after testing. */ }
    return {...result,ok:false,stale:true,reason:'测试期间分区来源或测试文件已改变，请重新读取并验证'};
  }
  const fingerprints=new Map<string,string>();
  const hash=(path:string,source:string)=>{
    if(!fingerprints.has(path))fingerprints.set(path,digest(source));
    return fingerprints.get(path)!;
  };
  const sources=[...new Set(paths.map((p:string)=>field(p)))].map(path=>{
    const source=read(project,path);
    return source===undefined ? {path,missing:true} : {path,bytes:Buffer.byteLength(source),revision:hash(path,source).slice(0,16)};
  });
  const result = queries===undefined ? undefined : inspectFiles(input,read);
  // Bind the receipt to all source bytes actually read, even outside returned lines.
  // Job counts, git status and perf are always fresh and never covered by this key.
  const inspectKey = compact && result ? digest(['inspect-v1',project,queries,input.maxBytes??6000,
    [...files].map(([path,value])=>[path,value===undefined?null:hash(path,value)]),result]) : undefined;
  const inspect = inspectKey && ifInspect===inspectKey ? {unchanged:true} : result;
  return { ...(cmd==='diagnose' ? {runtime:runtime()} : {}), ...(git ? {git:gitSummary(project)} : {}),
    ...projectJobs(project),filesRead:files.size, ...(paths.length ? {sources} : {}), inspect, ...(inspectKey?{inspectKey}:{}),
    ...(sections ? {sections} : {}), ...(input.flow ? {flow:localPerformance('flow')} : {}),
    ...(input.rounds ? {rounds:localPerformance('rounds')} : {}),
    ...(perf ? {performance:report(perf)} : {}) };
}
