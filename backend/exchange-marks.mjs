// “有待同步文件” marks: which finished turns left new files in /workspace/exchange.
//
// A mark is a hint for the NAS sync window and nothing more. It starts no upload: this container has no route
// to the NAS. Only a turn whose end Claude Code itself reported counts as finished — completed, or stopped by
// the user. A crash, a killed process or a service restart ends the process instead, and leaves no mark; a
// browser that disconnects changes nothing here, since conversations run on the server.
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { createHeldFiles } from './held-files.mjs';

export const EXCHANGE_NAME = 'exchange';
const MAX_MARKS = 50;
const MAX_FILES = 200;
const MAX_ENTRIES = 5000;

export async function createExchangeMarks({ root, stateDir, onChange = () => {}, describe = () => '' }) {
  const directory = path.join(root, EXCHANGE_NAME); const file = path.join(stateDir, 'exchange-marks.json');
  const busySince = new Map();   // conversation → start of the turn that is running
  let marks = []; let closed = false; let queue = Promise.resolve();
  try { const saved = JSON.parse(await fsp.readFile(file, 'utf8')); if (Array.isArray(saved)) marks = saved; } catch { /* none yet, or unreadable: hints only */ }

  async function save() { await fsp.writeFile(file + '.tmp', JSON.stringify(marks, null, 2), { mode: 0o600 }); await fsp.rename(file + '.tmp', file); }
  async function changedSince(since) {
    const files = []; let entries = 0; let truncated = false;
    const visit = async relative => {
      let list; try { list = await fsp.readdir(path.join(directory, relative), { withFileTypes: true }); } catch { return; }
      for (const entry of list) {
        if (++entries > MAX_ENTRIES || files.length >= MAX_FILES) { truncated = true; return; }
        if (entry.name.startsWith('.')) continue;
        const next = relative ? relative + '/' + entry.name : entry.name;
        if (entry.isDirectory()) await visit(next);
        else if (entry.isFile()) { const stat = await fsp.lstat(path.join(directory, next)).catch(() => null); if (stat && stat.ctimeMs >= since) files.push(next); }
      }
    };
    const stat = await fsp.lstat(directory).catch(() => null);
    if (stat?.isDirectory()) await visit('');
    return { files, truncated };
  }
  async function mark(id, outcome, since) {
    const { files, truncated } = await changedSince(since - 1000);
    if (!files.length || closed) return;
    const previous = marks.find(item => item.sessionId === id);
    const merged = [...new Set([...(previous?.files || []), ...files])].slice(-MAX_FILES);
    marks = [{ sessionId: id, name: String(describe(id) || '对话').slice(0, 80), outcome, at: new Date().toISOString(), files: merged, truncated: truncated || Boolean(previous?.truncated) },
      ...marks.filter(item => item !== previous)].slice(0, MAX_MARKS);
    await save(); onChange();
  }
  const held = createHeldFiles({ directory });
  function valid(items, check) { if (!Array.isArray(items) || !items.length || items.length > 5000 || !items.every(check)) throw Object.assign(new Error('文件清单格式不正确。'), { status: 400 }); }
  // Empties the outbox of files the page reports as synced, each named with the content that was synced. Anything
  // else under that name stays. Nothing is deleted here; see held-files.mjs.
  async function clean(files) {
    valid(files, item => typeof item?.path === 'string' && typeof item.version === 'string' && /^[0-9a-f]{64}$/.test(item.sha256));
    const removed = []; const kept = [];
    for (const { path: name, version, sha256 } of files) {
      try {
        if (!await held.takeOut(name, { version, sha256 })) { kept.push(name); continue; }
        removed.push(name);
        for (let folder = path.dirname(path.join(directory, name)); folder !== directory; folder = path.dirname(folder)) await fsp.rmdir(folder);
      } catch (error) { if (removed.at(-1) !== name && error.code !== 'missing') kept.push(name); }   // rmdir: folder not empty
    }
    const gone = new Set(removed);
    if (marks.some(item => item.files.some(name => gone.has(name)))) {
      marks = marks.map(item => ({ ...item, files: item.files.filter(name => !gone.has(name)) })).filter(item => item.files.length);
      await save(); onChange();
    }
    return { removed, kept };
  }
  const serial = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };

  return {
    // Fed with every status change of the chat bridge.
    observe(id, status) {
      if (closed) return;
      if (status.activity !== 'idle') { if (!busySince.has(id)) busySince.set(id, Date.now()); return; }
      const since = busySince.get(id);
      if (!busySince.delete(id)) return;
      // Files of a turn that failed are not carried over to a later successful one.
      if (status.process !== 'running' || !['completed', 'stopped'].includes(status.lastTurn)) return;
      serial(() => mark(id, status.lastTurn, since)).catch(error => console.error('Exchange mark not saved:', error.code || error.name));
    },
    list: () => ({ marks }),
    dismiss: id => serial(async () => { const left = marks.filter(item => item.sessionId !== id); if (left.length !== marks.length) { marks = left; await save(); onChange(); } return { marks }; }),
    clean: files => serial(() => clean(files)),
    held: () => serial(() => held.list()),
    restore: ids => serial(() => { valid(ids, id => typeof id === 'string'); return held.restore(ids); }),
    close() { closed = true; },
  };
}
