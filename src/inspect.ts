import { readSource } from './spec.ts';
import * as source from './source-core.mjs';

export type Inspection = {
  results: { path: string; hits: number; matches?: number[]; lines: [number, string][] }[];
  truncated: boolean;
  total: number;
};

export function inspectQuery(q: unknown): {
  path: string; find?: string; start?: number; before: number; after: number; count: number; contextual: boolean;
} {
  return source.inspectQuery(q);
}

export function inspectFiles(input: unknown, read = readSource): Inspection {
  return source.inspectFiles(input, read);
}
