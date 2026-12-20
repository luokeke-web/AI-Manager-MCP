// Nearest rank (one-based ceil(p*n)); never impute absent measurements as zero.
export function quantiles(values: readonly (number | null | undefined)[]) {
  const sorted = values.filter((n): n is number => n != null && Number.isFinite(n) && n >= 0).sort((a,b) => a-b);
  const rank = (p: number) => sorted[Math.ceil(p*sorted.length)-1] ?? null;
  return { n: sorted.length, p50: rank(.5), p95: rank(.95) };
}

// Tool intervals can overlap. Count the union once; a malformed pair invalidates the
// decomposition, not the independently recorded turn duration or TTFT.
export class ToolTimeline {
  open = new Map<string, number>();
  seen = new Set<string>();
  first?: number;
  last?: number;
  busySince = 0;
  busy = 0;
  rounds = 0;
  invalid = false;
  event(at: number, id: string, begin: boolean) {
    if (!id || (this.last !== undefined && at < this.last)) this.invalid = true;
    this.last = at;
    if (begin) {
      if (this.seen.has(id)) this.invalid = true;
      this.seen.add(id);
      if (!this.open.size) {
        this.first ??= at;
        this.rounds++;
        this.busySince = at;
      }
      this.open.set(id, at);
    } else if (!this.open.delete(id)) this.invalid = true;
    else if (!this.open.size) this.busy += at-this.busySince;
  }
  segments(start: number, end: number) {
    const valid = !this.invalid && !this.open.size && (this.last ?? start) <= end && (this.first ?? start) >= start;
    return {
      wallMs: end-start,
      toolRounds: valid ? this.rounds : null,
      toolWindowMs: valid ? this.busy : null,
      nonToolMs: valid ? end-start-this.busy : null,
      beforeToolsMs: valid && this.first !== undefined ? this.first-start : null,
      betweenToolsMs: valid && this.first !== undefined && this.rounds>1 ? this.last!-this.first-this.busy : null,
      afterToolsMs: valid && this.last !== undefined ? end-this.last : null,
    };
  }
}
