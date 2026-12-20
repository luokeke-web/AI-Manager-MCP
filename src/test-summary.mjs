// Keep test output and assertion values local. Only the runner's final aggregate
// and input locations cross the CLI boundary, even when a test prints JSON or TAP.
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
export default async function* summary(events) {
  let end;
  const failures=[];
  for await (const {type, data} of events) {
    if (type==='test:summary' && !data.file) end=data;
    if (type==='test:fail' && failures.length < 8 && !data.todo && !data.skip) {
      const file = data.file?.startsWith('file:') ? fileURLToPath(data.file) : data.file;
      const path = file && relative(process.cwd(), file).replaceAll('\\','/');
      failures.push({file:path && process.argv.slice(1).includes(path) ? path : undefined,
        line:Number.isSafeInteger(data.line) ? data.line : undefined});
    }
  }
  if (!end?.counts) return;
  const {tests, passed, failed, skipped, todo, cancelled}=end.counts;
  yield JSON.stringify({tests,passed,failed,skipped,todo,cancelled,failures});
}
