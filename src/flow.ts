import type { Usage } from './budget.ts';
import { digest } from './spec.ts';
import { ToolTimeline, quantiles } from './timing.ts';

// Only per-turn, in-memory fingerprints. Never return names, command strings,
// source text, call IDs, hashes or session identifiers.
function category(name: string, namespace?: string) {
  if (namespace === 'mcp__ai_manager' || /^(mcp__ai_manager__)?manager_/.test(name)) return 'manager';
  if (namespace === 'mcp__node_repl' || name === 'mcp__node_repl__js') return 'repl';
  if (!namespace && name === 'exec_command') return 'shell';
  if (!namespace && name === 'write_stdin') return 'session';
  return 'other';
}
// A tool window is not a model request. Only identify adjacent, single-call
// observations for manual review. Never parse shell commands, echo arguments,
// assume two reads are independent or skip a necessary status/lease check.
type Signal='read'|'wait'|'other';
function signal(p:any):Signal {
  if(p.name==='write_stdin' && !p.namespace){
    try { if(JSON.parse(p.arguments)?.chars==='')return 'wait'; } catch {}
  }
  if(p.name==='wait_agent' && (!p.namespace || p.namespace==='multi_agent_v1'))return 'wait';
  if(category(p.name,p.namespace)==='manager'){
    if(/^(mcp__ai_manager__)?manager_(list|status)$/.test(p.name))return 'read';
    if(/^(mcp__ai_manager__)?manager_team$/.test(p.name)){
      try {if(['board','status','inbox','quality','brief'].includes(JSON.parse(p.arguments)?.op))return 'read';} catch {}
    }
  }
  return 'other';
}
class Trace {
  roundSignals={single:0,overlap:0,managerReads:0,waits:0,adjacentReads:0,adjacentWaits:0};
  private previous?:Signal;
  private current?:Signal;
  private interrupted=false;
  private observe(p:any,begin:boolean) {
    const stats=this.roundSignals;
    if(begin){
      if(this.timeline.open.size===1){this.current=signal(p);this.interrupted=false;}
      else this.current=undefined;
    }else if(!this.timeline.open.size){
      if(!this.current)stats.overlap++;
      else {
        stats.single++;
        if(this.current==='read'){stats.managerReads++;if(this.previous==='read')stats.adjacentReads++;}
        if(this.current==='wait'){stats.waits++;if(this.previous==='wait')stats.adjacentWaits++;}
      }
      this.previous=this.interrupted?undefined:this.current;
    }
  }
  timeline = new ToolTimeline();
  calls = { shell: 0, session: 0, manager: 0, repl: 0, other: 0 };
  gaps: number[] = [];
  outputs: number[] = [];
  repeatedCalls = 0;
  repeatedLineBytes = 0;
  compactions = 0;
  args = new Set<string>();
  lines = new Set<string>();
  incompleteText = false;
  event(type: string, p: any, at: number) {
    if (type === 'compacted') {
      this.compactions++;this.previous=undefined;this.interrupted=true;
      this.args.clear();
      this.lines.clear();
      return;
    }
    if (type !== 'response_item') return;
    const begin = p.type === 'function_call' || p.type === 'custom_tool_call';
    if (!begin && p.type !== 'function_call_output' && p.type !== 'custom_tool_call_output') return;
    const t = this.timeline;
    if (!Number.isFinite(at) || typeof p.call_id !== 'string' || !p.call_id.trim()) { t.invalid = true; return; }
    if (begin && !t.open.size && t.last !== undefined) this.gaps.push(at - t.last);
    t.event(at, p.call_id, begin);
    if(!t.invalid && (!begin || typeof p.name==='string'))this.observe(p,begin);
    if (begin) {
      if (typeof p.name !== 'string') { t.invalid = true; return; }
      this.calls[category(p.name, p.namespace)]++;
      const input = p.type === 'function_call' ? p.arguments : p.input;
      if (typeof input !== 'string') return;
      const key = digest([p.namespace, p.name, input]);
      if (this.args.has(key)) this.repeatedCalls++;
      this.args.add(key);
      return;
    }
    const parts = typeof p.output === 'string' ? [p.output] : Array.isArray(p.output)
      ? p.output.filter((part: any) => ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string').map((part: any) => part.text) : [];
    if (!parts.length || (Array.isArray(p.output) && parts.length !== p.output.length)) this.incompleteText = true;
    if (!parts.length) return;
    const current = new Set<string>();
    let bytes = 0;
    for (const part of parts) {
      bytes += Buffer.byteLength(part);
      for (const line of part.split(/\r?\n/)) {
        const size = Buffer.byteLength(line);
        if (size < 80 || !line.trim()) continue;
        const key = digest(line);
        if (this.lines.has(key)) this.repeatedLineBytes += size;
        current.add(key);
      }
    }
    this.outputs.push(bytes);
    for (const key of current) this.lines.add(key);
  }
  finish(start: number, end: number, rows: Usage[]) {
    const segments = this.timeline.segments(start, end);
    return {
      requestTokens: { input: quantiles(rows.map((u) => u.input)), uncached: quantiles(rows.map((u) => u.input - u.cached)),
        output: quantiles(rows.map((u) => u.output)) },
      compactions: this.compactions,
      tools: segments.toolWindowMs === null ? null : {
        ...segments, calls: this.calls, gapMs: quantiles(this.gaps), repeatedExactCalls: this.repeatedCalls,
        observedTextBytes: this.outputs.reduce((sum, bytes) => sum + bytes, 0),
        repeatedLongLineBytes: this.repeatedLineBytes, partialText: this.incompleteText,
      },
    };
  }
}

export class FlowMeter {
  trace = new Trace();
  last?: ReturnType<Trace['finish']>;
  start() { this.trace = new Trace(); }
  finish(start: number, end: number, rows: Usage[]) { this.last = this.trace.finish(start, end, rows); }
}
