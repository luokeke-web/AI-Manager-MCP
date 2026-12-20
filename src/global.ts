import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { mkdirSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { assert, digest, root } from './spec.ts';
import pkg from '../package.json' with { type: 'json' };

type Change = { file: string; before?: string; after?: string };
function read(file: string) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return undefined;
  assert(st.isFile() && !st.isSymbolicLink() && st.nlink === 1, `不是独立普通文件 ${file}`);
  const raw = readFileSync(file),
    value = raw.toString('utf8');
  assert(raw.equals(Buffer.from(value)), `需要 UTF-8 文件 ${file}`);
  return value;
}
function apply({ file, before, after }: Change) {
  assert(read(file) === before, `文件在操作期间发生变化 ${file}`);
  if (after === undefined) {
    unlinkSync(file);
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), '.aim-' + randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, after, {
      flag: 'wx',
      mode: lstatSync(file, { throwIfNoEntry: false })?.mode ?? 0o600,
    });
    renameSync(tmp, file);
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
}
export function configure(
  action: string,
  home = homedir(),
  codex = process.env.CODEX_HOME || join(home, '.codex'),
  manager = root,
) {
  assert(
    ['install', 'status', 'uninstall'].includes(action),
    '用法 node src/global.ts install|status|uninstall',
  );
  const dir = join(home, '.agents', 'skills', 'ai-manager');
  const record = join(codex, 'ai-manager-install.json');
  const prior = read(record);
  const owned = prior ? JSON.parse(prior) : undefined;
  if (owned) assert(owned.manager === manager, '已有其他位置的安装，请先在原目录回退');
  const config = join(codex, 'config.toml'),
    rules = join(codex, 'AGENTS.md');
  const skill = join(dir, 'SKILL.md');
  const source = (file: string) =>
    readFileSync(join(manager, 'integration', file), 'utf8')
      .replace(/^\uFEFF/, '')
      .trimEnd();
  const server = [
    '[mcp_servers.ai_manager]',
    `command = ${JSON.stringify(process.execPath)}`,
    `args = [${JSON.stringify(join(manager, 'src', 'mcp.ts'))}]`,
    `cwd = ${JSON.stringify(manager)}`,
    'enabled = true',
    'env = { AIM_MANAGED = "1" }',
  ].join('\n');
  const targets = [
    {
      id: 'skill',
      file: skill,
      value: source('ai-manager/SKILL.md').replaceAll('{{CLI}}', () => join(manager, 'src', 'cli.ts')) + '\n',
    },
    {
      id: 'ui',
      file: join(dir, 'agents', 'openai.yaml'),
      value: source('ai-manager/agents/openai.yaml') + '\n',
    },
    { id: 'mcp', file: config, value: server, marker: '# AI-Manager' },
    {
      id: 'rules',
      file: rules,
      value: source('global.md').replaceAll('{{SKILL}}', () => skill),
      marker: '<!-- AI-Manager',
    },
  ];
  const changes: Change[] = [];
  const state: Record<string, any> = {};
  const active: Record<string, boolean> = {};
  for (const { id, file, value, marker } of targets) {
    const before = read(file),
      original = before ?? '',
      saved = owned?.parts?.[id];
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const fmt = (s: string) => s.replace(/\r?\n/g, newline);
    const block = marker
      ? `${marker} BEGIN${id === 'rules' ? ' -->' : ''}\n${value}\n${marker} END${id === 'rules' ? ' -->' : ''}\n`
      : value;
    const want = fmt(block);
    active[id] = marker ? original.includes(want) : original === want;
    if (action === 'status' || (action === 'uninstall' && !saved)) continue;
    let after: string | undefined;
    const created = saved?.created ?? before === undefined;
    if (marker) {
      const previous = saved?.block;
      if (previous) {
        const old = fmt(previous);
        assert(original.split(old).length === 2, `受管段已被手工修改，保留原文件 ${file}`);
        const replacement = action === 'install' ? fmt(saved.separator) + want : '';
        after = original.replace(old, () => replacement);
        if (action === 'uninstall' && created && !after) after = undefined;
      } else {
        assert(
          !original.includes(marker + ' BEGIN') && !original.includes(marker + ' END'),
          '遇到未登记的 AI-Manager 配置段',
        );
        if (id === 'mcp')
          assert(
            !/^\s*(?:\[\s*['"]?mcp_servers['"]?\s*\.\s*['"]?ai_manager\b|mcp_servers\.ai_manager\b|ai_manager\s*=)/m.test(
              original,
            ),
            '已有用户级同名 MCP，未覆盖',
          );
        const separator = original && !original.endsWith('\n') ? newline : '';
        after = original + separator + want;
      }
      const separator = saved?.separator ?? (original && !original.endsWith('\n') ? newline : '');
      state[id] = { created, separator, block: separator + want };
    } else {
      assert(
        saved ? digest(original) === saved.hash : before === undefined,
        `已有同名或手动修改的技能文件，未覆盖 ${file}`,
      );
      after = action === 'install' ? want : undefined;
      state[id] = { created, hash: digest(want) };
    }
    if (after !== before) changes.push({ file, before, after });
  }
  if (action === 'status')
    return {
      registered: !!owned,
      version: owned?.version,
      active,
      override: !!read(join(codex, 'AGENTS.override.md'))?.trim(),
    };
  const next =
    action === 'install'
      ? JSON.stringify({ manager, version: pkg.version, parts: state }, null, 2) + '\n'
      : undefined;
  if (prior !== next) changes.push({ file: record, before: prior, after: next });
  const applied: Change[] = [];
  try {
    for (const change of changes) {
      apply(change);
      applied.push(change);
    }
  } catch (error) {
    for (const { file, before, after } of applied.reverse()) apply({ file, before: after, after: before });
    throw error;
  }
  return { action, changed: changes.length, version: pkg.version };
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(configure(process.argv[2] ?? 'status')));
  } catch (e) {
    console.error(e instanceof Error ? e.message : '配置失败');
    process.exitCode = 1;
  }
}
