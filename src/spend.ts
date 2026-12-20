import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { assert } from './spec.ts';
import type { Usage } from './budget.ts';

// One explicit flat rate per local installation, already including relay discounts.
// No default prices, no use of pending estimates as measured usage.
export function cost(usage: Usage & { measured: number; unknown: number; reserved: number }, rates: any) {
  const valid = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1e9;
  assert(rates && typeof rates.currency === 'string' && /^[A-Z]{3}$/.test(rates.currency) &&
    [rates.input, rates.cached, rates.output].every(valid) &&
    (rates.warnAt === undefined || (valid(rates.warnAt) && rates.warnAt > 0)), '费率配置无效');
  const total = ((usage.input - usage.cached) * rates.input + usage.cached * rates.cached + usage.output * rates.output) / 1e6;
  const measured = usage.measured > 0;
  return { currency: rates.currency, calculated: measured ? Number(total.toFixed(8)) : null,
    partial: !measured || usage.unknown > 0 || usage.reserved > 0,
    ...(rates.warnAt === undefined ? {} : { warning: measured ? total >= rates.warnAt : null }) };
}
export function spend(dir: string, usage: Parameters<typeof cost>[0]) {
  try {
    const file = join(dir, 'rates.json');
    const s = lstatSync(file, { throwIfNoEntry: false });
    if (!s) return;
    if (!s.isFile() || s.isSymbolicLink() || s.size > 2048) throw Error();
    return cost(usage, JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  } catch { return { error: '费率配置无效' }; }
}
