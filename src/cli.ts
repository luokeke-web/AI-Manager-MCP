// Read-only commands should not load the job scheduler, agent or review engine.
import type { Store } from './store.ts';
import { readFileSync } from 'node:fs';
import { loadSpec, assert } from './spec.ts';
import pkg from '../package.json' with { type: 'json' };

// A read-only performance audit does not need an order database or a running service.
const audit = ['pipeline','cycle','plan','perf', 'context', 'diagnose', 'verify', 'inspect'].includes(process.argv[2]);
let store: Store;
async function inspectCatalog() {
  const { currentRuntime, currentCatalog } = await import('./agent.ts');
  const { health } = await import('./recovery.ts');
  const runtime = currentRuntime();
  const active = health(store);
  // Only invoke the CLI selected by the trusted runtime resolver, never an arbitrary path from SQLite.
  if (active.engine && active.engine !== runtime.engine)
    throw new Error('当前终端与后台使用的模型运行时不一致，请从同一运行环境查询');
  return currentCatalog();
}
function request() {
  const raw = readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
  assert(Buffer.byteLength(raw) <= 65536, 'JSON input exceeds 64 KiB');
  try { return JSON.parse(raw); } catch { throw Error('Invalid JSON on stdin'); }
}
async function main([cmd, arg, flag, ...extra]: string[]) {
  if (process.env.AIM_PROFILE === 'portable' && ['start', 'serve', 'recover', 'stop', 'submit'].includes(cmd))
    return { running: false, state: 'portable', reason: '可移植模式不使用外部后台' };
  switch (cmd) {
    case 'pipeline': {
      assert(arg==='-' && flag===undefined,'pipeline - 仅从标准输入接收已核实的计划');
      const { pipeline }=await import('./pipeline.ts');
      const result=pipeline(request());
      if(!result.ok)process.exitCode=1;
      return result;
    }
    case 'cycle': {
      assert(arg==='-' && !flag,'cycle - 只接收标准输入的本地测试计划');
      const { cycle } = await import('./cycle.ts');
      const result=cycle(request());
      if(!result.ok)process.exitCode=1;
      return result;
    }
    case 'plan': {
      const {design}=await import('./work.ts');
      assert(!arg||arg==='-','仅从标准输入接收委托');
      const raw=readFileSync(0,'utf8').replace(/^\uFEFF/,'').trim();
      assert(Buffer.byteLength(raw)<=65536,'单次输入限制为 64 KiB');
      return design(raw.startsWith('{')?JSON.parse(raw):{wish:raw});
    }
    case 'context':
    case 'diagnose':
    case 'verify': {
      assert(!flag && (!arg || arg === '-'), 'Use JSON on stdin');
      const { batch } = await import('./batch.ts');
      const result = batch(cmd, request());
      if ('ok' in result && !result.ok) process.exitCode = 1;
      return result;
    }
    case 'inspect': {
      const { inspectFiles } = await import('./inspect.ts');
      return inspectFiles(JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/, '')));
    }
    case 'handoff':
    case 'withdraw':
    case 'resume': {
      const { transfer } = await import('./transfer.ts');
      const quick = cmd === 'resume' && arg === '--quick';
      if (cmd === 'resume') assert(!extra.length && (quick ? (!flag || flag === '--meter') : !arg || arg === '-'),
        '用法 resume 或 resume --quick [--meter]');
      let meter;
      if ((cmd === 'handoff' && arg === '--meter') || (quick && flag === '--meter')) {
        try { meter = (await import('./local-meter.ts')).sample(); } catch { /* Preserve the reservation if the receipt is missing. */ }
      }
      return transfer(store, quick ? 'quick' : cmd, JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/, '')), meter);
    }
    case 'board': {
      assert(arg==='-'&&!flag,'board - 从标准输入接收本人的票据');
      const input=request();
      assert(input&&typeof input==='object'&&Object.keys(input).length===1&&input.ticket,'仅需主导者票据');
      const { coordinate } = await import('./team-board.ts');
      return coordinate(store,{op:'board',ticket:input.ticket});
    }
    case 'team': {
      const { coordinate } = await import('./team-board.ts');
      const action = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
      let meter;
      if (arg === '--meter' && (['claim', 'finish'].includes(action.op) || (action.op === 'start' && action.estimate))) {
        try {
          meter = (await import('./local-meter.ts')).sample();
        } catch {
          /* Missing usage is charged against the reservation. */
        }
      }
      const directory=action.op==='dispatch' && process.env.AIM_PROVIDERS === undefined && process.env.AIM_PROFILE!=='portable'
        ?await inspectCatalog().catch(()=>({source:'discovery_failed',models:[]})):undefined;
      const result:any = coordinate(store, action, meter, directory);
      if (action.op === 'dispatch' && action.preview) {
        if(directory&&result.actions?.some((item:any)=>item.selection)){for(const item of result.actions)if(item.selection)item.preview=item.selection;return result;}
        if(process.env.AIM_PROFILE!=='portable')return (await import('./routing.ts')).previewDispatch(result,async()=>directory??await inspectCatalog());
      }
      if (action.op === 'doctor') return { ...result, via: 'cli', connectedMcp: 'unknown' };
      return result;
    }
    case 'models':
      return inspectCatalog();
    case 'route': {
      const { parseBrief, preview, routePreview } = await import('./routing.ts');
      if (arg === '-') {
        const brief = parseBrief(JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, '')));
        return routePreview(await inspectCatalog(), brief);
      }
      const spec = loadSpec(arg);
      return preview(spec, await inspectCatalog());
    }
    case 'tokens': {
      const { countTokens } = await import('./tokenizer.ts');
      const text = readFileSync(0, 'utf8');
      assert(Buffer.byteLength(text) <= 1_048_576, '单次计数输入限制为 1 MiB');
      const { counts, ...meter } = await countTokens([text], arg);
      return { ...meter, tokens: counts[0], bytes: Buffer.byteLength(text) };
    }
    case 'perf': {
      if (arg === 'mix') {
        assert(flag === '-' && !extra.length, 'Use perf mix -');
        return (await import('./mix.ts')).mixReport(request());
      }
      if (arg !== 'report') return (await import('./performance.ts')).localPerformance(arg);
      assert(!extra.length && (!flag || flag === '-'), 'Use perf report or perf report -');
      const { report } = await import('./usage-report.ts');
      return report(flag ? request() : {});
    }
    case 'doctor':
      return { ...(await import('./team-board.ts')).coordinate(store, { op: 'doctor' }), via: 'cli', connectedMcp: 'unknown' };
    case 'health':
      return (await import('./recovery.ts')).health(store);
    case 'start':
    case 'recover':
      assert(!arg, '请使用 start 或 recover');
      return (await import('./recovery.ts')).start(store, cmd === 'recover');
    case 'serve':
      assert(!extra.length && (!arg || arg === '--recover' || (arg === '--start' && flag)), '后台启动参数无效');
      return (await import('./recovery.ts')).serve(store, arg === '--recover', flag);
    case 'stop':
      return store.stop();
    case 'list-brief':
      return store.listBrief(arg);
    case 'list':
      return store.list();
    case 'status':
      return store.summary(arg);
    case 'cancel':
      return store.cancel(arg);
    case 'patch':
      return (await import('./report.ts')).exportPatch(store, arg);
    case 'validate': {
      const s = loadSpec(arg);
      return { wish: s.wish, write: s.write, checks: s.checks.map((c) => c.id) };
    }
    case 'submit': {
      const spec = loadSpec(arg);
      const worker = await (await import('./recovery.ts')).start(store, true);
      assert(worker.running, `没有可用的调度器（${worker.state}），请先核对 doctor 和原队列`);
      assert(worker.managerVersion === pkg.version, '请重启组长后台以加载本版调度器');
      const { currentRuntime } = await import('./agent.ts');
      if (worker.source === 'AIM_PROVIDERS' || process.env.AIM_PROVIDERS !== undefined)
        assert(worker.engine === currentRuntime().engine, '后台模型配置不一致，未提交任务');
      const id = store.submit(spec, { pid: worker.pid, manager: pkg.version });
      return { id, status: store.get(id).status, pid: worker.pid };
    }
    default:
      throw new Error(
        '用法 node src/cli.ts pipeline -|cycle -|plan -|board -|team -|context|diagnose|verify|inspect|handoff|withdraw|resume [--quick [--meter]]|start|recover|stop|health|doctor|perf [turn|stages|flow|focus|trend|rounds|N|report [-]|mix -]|tokens [model]|models|route <name.json 或 ->|list|validate <name.json>|submit <name.json>|status <id>|patch <id>|cancel <id>',
      );
  }
}
try {
  if (!audit) {
    const { Store } = await import('./store.ts');
    store = new Store();
  }
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (e) {
  console.log(JSON.stringify({ error: e instanceof Error ? e.message : '执行异常' }));
  process.exitCode = 1;
} finally {
  store?.close();
}
