import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

type ResolveOptions = {
  env: Readonly<Record<string, string | undefined>>;
  platform: string;
  searchPath: (name: string) => readonly string[];
  exists: (path: string) => boolean;
};

export function resolveRuntime({ env, platform, searchPath, exists }: ResolveOptions) {
  for (const source of ['AIM_CODEX', 'CODEX_APP_RUNTIME_CLI_PATH'] as const) {
    const engine = env[source]?.trim().replace(/^"(.+)"$/, '$1');
    if (!engine || /\.(?:ps1|cmd)$/i.test(engine)) continue;
    if (source === 'AIM_CODEX' || exists(engine)) return { engine, source };
  }
  if (platform !== 'win32') return { engine: 'codex', source: 'PATH' };

  for (const entry of searchPath('codex.exe')) {
    const engine = entry.trim();
    if (win32.isAbsolute(engine) && win32.basename(engine).toLowerCase() === 'codex.exe' && exists(engine)) {
      return { engine, source: 'PATH' };
    }
  }
  return { engine: 'codex.exe', source: 'unresolved' };
}

function probe(file: string, arg: string, cwd?: string): string | null {
  try {
    const result = spawnSync(file, [arg], {
      cwd,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_V8_COVERAGE: '' },
      shell: false,
      windowsHide: true,
      timeout: 3000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    return result.error || result.status !== 0 ? null : result.stdout.trim();
  } catch {
    return null;
  }
}

function searchWindowsPath(name: string): string[] {
  // where.exe also searches its working directory. Keep the project out of that lookup.
  const system = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  return probe(win32.join(system, 'where.exe'), name, system)?.split(/\r?\n/) ?? [];
}

export function runtimeInfo(): { engine: string; source: string; version: string | null } {
  const runtime = resolveRuntime({
    env: process.env,
    platform: process.platform,
    searchPath: searchWindowsPath,
    exists: existsSync,
  });
  const output = runtime.source === 'unresolved' ? null : probe(runtime.engine, '--version');
  // Do not expose arbitrary CLI output in health reports.
  const version = output?.match(/^(?:codex(?:-cli)? )?v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/i)?.[0] ?? null;
  return { ...runtime, version };
}
