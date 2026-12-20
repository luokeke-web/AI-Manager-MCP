import { readSource } from './spec.ts';
import type { Inspection } from './inspect.ts';
import * as source from './source-core.mjs';

type Section = { id: string; unchanged: true } | ({ id: string; key: string | null } & Inspection);

// JS worksets and the CLI must issue interchangeable receipts, even when
// switching from a source-only read to a fresh, isolated test run.
export function inspectSections(project: string, sections: unknown, read = readSource): Section[] {
  return source.inspectSections(project, sections, read);
}
