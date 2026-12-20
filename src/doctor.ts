import { parseProviders } from './providers.ts';
import { profile } from './provider-config.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { configure } from './global.ts';
import { root } from './spec.ts';
import type { Store } from './store.ts';

// No job creation, model discovery, provider calls, log scans or user-supplied commands.
export function doctor(store: Store) {
  const started = performance.now();
  const elapsed = () => Math.round((performance.now() - started) * 100) / 100;
  const portable = process.env.AIM_PROFILE === 'portable';
  let disk: string | null = null;
  let integration = 'unknown';
  try {
    const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
    if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)) disk = version;
    if (profile) {
      const {models,catalog}=parseProviders(profile.config);
      const missing=Object.values(catalog.routes!).some(id=>{const key=models.get(id)?.keyEnv;return key && !process.env[key]});
      integration = missing ? 'credentials_missing' : 'providers';
    }
    else if (!portable) {
      const state = configure('status');
      integration = !state.registered ? 'unregistered' : state.override ? 'override' :
        state.version === disk && state.active && Object.values(state.active).every(Boolean) ? 'current' : 'mismatch';
    }
  } catch { /* An unrelated or partial installation must not expose its paths. */ }
  if (portable) return {
    disk, loaded: pkg.version, integration: 'portable', worker: { running: false, required: false },
    ready: disk === pkg.version, transport: 'stdio', agents: 'host', checkMs: elapsed(),
  };
  const report = store.recoveryReport();
  return {
    disk, loaded: pkg.version, integration, ...report,
    ready: disk === pkg.version && report.worker.running && report.worker.version === disk &&
      (integration === 'current' || integration === 'providers') && report.jobs.unknown === 0 && report.jobs.expired === 0,
    checkMs: elapsed(),
  };
}
