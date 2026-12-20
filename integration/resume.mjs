// Local REPL entry point. Only call for an explicit new-chat handoff request.
// Loading the module alone never reads or claims a handoff.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'src', 'cli.ts');
const text = path => readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n').trim();

// A changed installation must be reviewed before a one-use claim, not after it.
export function resumeRules(home = homedir()) {
  const installed = text(join(home, '.agents', 'skills', 'ai-manager', 'SKILL.md'));
  const expected = text(join(root, 'integration', 'ai-manager', 'SKILL.md')).replaceAll('{{CLI}}', () => cli);
  const split = installed.indexOf('\n- 同聊天续办');
  if (installed !== expected || !installed.startsWith('---\nname: ai-manager\n') ||
      !installed.slice(0, split).includes('**新聊天用户明确接交接**') || split < 0)
    throw Error('技能有变化，尚未领取。请先阅读本机 ai-manager/SKILL.md。');
  return installed.slice(installed.indexOf('# AI-Manager'), split);
}

export function resume(request) {
  const rules = resumeRules();
  // No shell, no project in argv, no new process when the module is imported.
  const r = spawnSync('node', [cli, 'resume', '--quick'], {
    cwd: root, input: JSON.stringify(request), encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  let data;
  try { data = JSON.parse(r.stdout); } catch { /* never propagate raw diagnostics */ }
  if (r.status === 1 && typeof data?.error === 'string') {
    const known = ['本项目没有有效的本机交接', '本机没有可领取的交接', '工作区有多个待领交接，请明确指定原项目',
      '交接已过期或不属于本项目', '交接与当前工作区不一致', '请只指定 project 或 workspace，可附 estimate',
      '剩余 Token 预算不足，停止新增派单', 'Token 预算应为 1 到 10 亿的整数'];
    if (known.includes(data.error)) return { rules, summary: { claimed: false, error: data.error } };
  }
  const claimed = data?.state === 'resumed' && data.summary?.claimed === true && data.claim?.lease;
  const held = data?.state === 'transferred' && data.summary?.claimed === false && !data.claim &&
    ['paused','reconsider','read','clarify','reply'].includes(data.summary.control?.state);
  if (r.status !== 0 || !data?.ticket || (!claimed && !held))
    throw Error('领取结果待核实，请勿重试或新开。');
  // Default inspection/JSON only shows the relevant skill section and safe CLI summary.
  return Object.defineProperties({ rules, summary: data.summary }, {
    ticket: { value: data.ticket }, claim: { value: data.claim },
  });
}
