// What was synced last under each path: { version, size, sha256, at, target } per account. Tells the page what is
// new, and tells an update whether the file at the target still is the one this service put there.
// Entries count only for the target they were written to, so another disk or NAS starts with a clean slate.
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { writeAtomic } from './atomic.mjs';
import { errorCode } from './errors.mjs';

export async function createSynced({ stateDir, tasks, log }) {
  const file = path.join(stateDir, 'synced.json'); const accounts = new Map(); let queue = Promise.resolve();
  const of = account => { if (!accounts.has(account)) accounts.set(account, new Map()); return accounts.get(account); };
  try { for (const [account, entries] of Object.entries(JSON.parse(await fsp.readFile(file, 'utf8')).accounts)) accounts.set(account, new Map(Object.entries(entries))); }
  catch (error) { if (error.code !== 'ENOENT') log(`the list of synced files is unreadable, rebuilt from the tasks (${errorCode(error)})`); }
  const record = (task, item) => { const known = of(task.account).get(item.path); if (!known || known.at < item.syncedAt) of(task.account).set(item.path, { version: item.version, size: item.size, sha256: item.sha256, at: item.syncedAt, target: task.target }); };
  // The list is saved once per task; what a crash cut off is still in the task files.
  for (const task of tasks) for (const item of task.files) if (item.state === 'synced' && item.syncedAt) record(task, item);
  return {
    record,
    get(account, name, target) { const entry = of(account).get(name); return entry && entry.target === target ? entry : null; },
    save() { const run = queue.then(() => writeAtomic(file, JSON.stringify({ version: 1, accounts: Object.fromEntries([...accounts].map(([account, entries]) => [account, Object.fromEntries(entries)])) }))); queue = run.catch(() => {}); return run; },
  };
}
