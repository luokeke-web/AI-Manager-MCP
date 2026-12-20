import { assert } from './spec.ts';
import { BudgetExceeded } from './teams.ts';

// Input already includes cache hits. Reasoning is a subset of output.
export type Usage = { input: number; cached: number; output: number };
export type Ledger = Usage & {
  measured: number;
  estimated: number;
  unknown: number;
  pending: Record<string, number>;
};
export const newLedger = (): Ledger => ({
  input: 0,
  cached: 0,
  output: 0,
  measured: 0,
  estimated: 0,
  unknown: 0,
  pending: {},
});
export const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
export function normalize(raw: any): Usage | undefined {
  const input = raw?.input_tokens,
    output = raw?.output_tokens;
  const cached = raw?.cached_input_tokens ?? raw?.input_tokens_details?.cached_tokens ?? 0;
  if (!count(input) || !count(output) || !count(cached) || cached > input || !count(input + output)) return;
  return { input, cached, output };
}
export function balance(l: Ledger, limit: number) {
  const reserved = Object.values(l.pending).reduce((a, b) => a + b, 0);
  const actual = l.input + l.output;
  const available = limit - actual - l.estimated - reserved;
  return {
    limit,
    actual,
    input: l.input,
    cached: l.cached,
    uncached: l.input - l.cached,
    output: l.output,
    measured: l.measured,
    estimated: l.estimated,
    unknown: l.unknown,
    reserved,
    remaining: Math.max(0, available),
    overrun: Math.max(0, -available),
  };
}
export function reserve(l: Ledger, key: string, n: number, limit: number) {
  assert(count(n) && n > 0 && !Object.hasOwn(l.pending, key), '预留用量无效');
  if (balance(l, limit).remaining < n) throw new BudgetExceeded('剩余 Token 预算不足，停止新增派单');
  l.pending[key] = n;
}
export function settle(l: Ledger, key: string, u?: Usage) {
  assert(Object.hasOwn(l.pending, key), '没有对应的预算预留');
  if (u) {
    l.input += u.input;
    l.output += u.output;
    l.cached += u.cached;
    l.measured++;
  } else {
    l.estimated += l.pending[key];
    l.unknown++;
  }
  delete l.pending[key];
}
export function tokenLimit(n: unknown, fallback: number) {
  if (n === undefined) return fallback;
  assert(count(n) && n > 0 && n <= 1_000_000_000, 'Token 预算应为 1 到 10 亿的整数');
  return n;
}
export const jobLimit = 500_000;
