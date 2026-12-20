// Configuration comes only from the process owner, never from a job, MCP call or model.
import { isAbsolute } from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import { digest } from './source-core.mjs';

export function readProfile(env = process.env) {
  if (env.AIM_PROFILE === 'portable' || env.AIM_PROVIDERS === undefined) return;
  try {
    const file = env.AIM_PROVIDERS;
    if (!isAbsolute(file) || !env.AIM_HOME || !isAbsolute(env.AIM_HOME)) throw Error();
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 65536) throw Error();
    const config = JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    const id = digest(config);
    if (env.AIM_PROFILE_PIN && env.AIM_PROFILE_PIN !== id) throw Error();
    return { config, id };
  } catch {
    throw Error('请指定绝对路径 AIM_HOME 和有效的本地 AIM_PROVIDERS 配置文件');
  }
}
export const profile = readProfile();
