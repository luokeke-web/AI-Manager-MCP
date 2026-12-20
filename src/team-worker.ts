import { parentPort } from 'node:worker_threads';
import { coordinate } from './team-board.ts';
import { Store } from './store.ts';

// Single writer per stdio connection. Other connections still coordinate through SQLite.
const port = parentPort!;
const store = new Store();
port.on('message', (action) => {
  if (action === null) {
    store.close();
    port.close();
    return;
  }
  try {
    port.postMessage({ text: JSON.stringify(action.request ? coordinate(store,action.request,undefined,action.directory) : coordinate(store, action)), isError: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : '执行异常';
    port.postMessage({ text: JSON.stringify({ error: message }), isError: true });
  }
});
