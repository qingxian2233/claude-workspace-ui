// Sync tasks. A task exists only because the user pressed “确认并同步”; it names the exact file versions the
// user saw. State is written atomically before and after every step, so any crash leaves a task that can be
// looked at and retried — and nothing starts by itself after a restart.
//
// task.state   queued → preparing (hashes, manifest) → uploading → completed | partial | failed
//              interrupted: the service stopped meanwhile; continues only when the user presses 重试
// file.state   pending → uploading → synced | conflict | failed
//
// How one file gets to its place without replacing another is the job of the store (folder-store / webdav-store).
// Each account has its own queue, so one person's large task does not hold up the other's.
import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fail, errorCode } from './errors.mjs';
import { writeAtomic } from './atomic.mjs';
import { checkRelative } from './exchange.mjs';
import { createSynced } from './synced.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTIVE = new Set(['queued', 'preparing', 'uploading']);
const KEEP_TASKS = 200;

export async function createTasks({ stateDir, exchanges, store, limits, retryDelays = [1000, 5000], log = () => {} }) {
  const directory = path.join(stateDir, 'tasks');
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const tasks = new Map();
  const progress = new Map();   // task id → bytes of the file being sent (memory only)
  const stopping = new AbortController();
  const workers = new Map();    // account → its queue
  const fileOf = id => path.join(directory, id + '.json');

  for (const name of await fsp.readdir(directory)) {
    if (!name.endsWith('.json') || !UUID.test(name.slice(0, -5))) { if (name.endsWith('.tmp')) await fsp.rm(path.join(directory, name), { force: true }); continue; }
    try { const task = JSON.parse(await fsp.readFile(path.join(directory, name), 'utf8')); if (task.version === 1 && task.id === name.slice(0, -5)) tasks.set(task.id, task); }
    catch (error) { log(`ignored an unreadable task file (${errorCode(error)})`); }
  }
  const synced = await createSynced({ stateDir, tasks: tasks.values(), log });
  for (const task of tasks.values()) if (ACTIVE.has(task.state)) await interrupt(task);
  await store.start();

  async function save(task) { task.updatedAt = new Date().toISOString(); await writeAtomic(fileOf(task.id), JSON.stringify(task, null, 2)); }
  async function interrupt(task) {
    for (const file of task.files) if (file.state === 'uploading') file.state = 'pending';
    task.state = 'interrupted'; await save(task);
  }
  function owned(account, id) {
    const task = UUID.test(String(id)) ? tasks.get(id) : null;
    if (!task || task.account !== account) throw fail(404, 'no_task', '找不到这个同步任务。');
    return task;
  }
  const count = (task, state) => task.files.filter(file => file.state === state).length;
  function view(task, { files = true } = {}) {
    const done = task.files.filter(file => file.state === 'synced').reduce((sum, file) => sum + file.size, 0);
    return { id: task.id, sessionId: task.sessionId, state: task.state, createdAt: task.createdAt, updatedAt: task.updatedAt,
      totals: { files: task.files.length, bytes: task.files.reduce((sum, file) => sum + file.size, 0), sentBytes: done + (progress.get(task.id) || 0),
        synced: count(task, 'synced'), failed: count(task, 'failed'), conflicts: count(task, 'conflict') },
      ...(files ? { files: task.files.map(({ path: name, size, version, sha256, state, error }) => ({ path: name, size, version, sha256: sha256 || null, state, error: error?.message || null })), manifest: task.manifest } : {}) };
  }

  // The request names files and versions only. There is no field for a remote path, and unknown fields are
  // refused, so nobody can believe such a field was honoured.
  function parse(account, body) {
    const only = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
    if (!only(body, ['id', 'sessionId', 'confirmed', 'files'])) throw fail(400, 'bad_request', '请求含有不支持的字段。');
    if (body.confirmed !== true) throw fail(400, 'not_confirmed', '同步需要在界面上确认。');
    if (!UUID.test(String(body.id))) throw fail(400, 'bad_task_id', '任务 ID 无效。');
    if (body.sessionId !== null && !UUID.test(String(body.sessionId))) throw fail(400, 'bad_session_id', '会话 ID 无效。');
    if (!Array.isArray(body.files) || !body.files.length) throw fail(400, 'no_files', '请先选择要同步的文件。');
    if (body.files.length > limits.taskFiles) throw fail(413, 'too_many_files', `一次最多同步 ${limits.taskFiles} 个文件。`);
    const seen = new Set();
    const files = body.files.map(file => {
      if (!only(file, ['path', 'version', 'update']) || ![undefined, true, false].includes(file.update) || typeof file.version !== 'string' || !/^[\w-]{22}$/.test(file.version)) throw fail(400, 'bad_request', '文件清单格式不正确。');
      checkRelative(file.path);
      // Many NAS file systems ignore case and Unicode form: two such names would be one file there.
      const key = file.path.normalize('NFC').toLowerCase();
      if (seen.has(key)) throw fail(400, 'duplicate', '清单里有重复的文件，或只有大小写不同的文件。');
      seen.add(key); return { path: file.path, version: file.version, ...(file.update ? { update: true } : {}) };
    }).sort((a, b) => (a.path < b.path ? -1 : 1));
    return { files, digest: crypto.createHash('sha256').update(JSON.stringify([account, body.sessionId, files])).digest('hex') };
  }

  const creating = new Map();   // id → { digest, promise }: two simultaneous requests share one creation
  async function create(account, body) {
    const { files, digest } = parse(account, body);
    const same = other => { if (other !== digest) throw fail(409, 'task_id_used', '这个任务 ID 已用于另一批文件。'); };
    const known = tasks.get(body.id);
    if (known) { same(known.digest); return { task: view(known), created: false }; }
    const pending = creating.get(body.id);
    if (pending) { same(pending.digest); await pending.promise; return { task: view(owned(account, body.id)), created: false }; }
    const promise = (async () => {
      await store.check(account);
      let bytes = 0; const checked = [];
      for (const file of files) {
        const { size, version } = await exchanges.get(account).inspect(file.path);
        if (version !== file.version) throw fail(409, 'changed', `“${file.path}”在你查看之后被修改了，请刷新后重新选择。`);
        bytes += size; checked.push({ path: file.path, size, version, sha256: null, state: 'pending', error: null, ...(file.update ? { update: true } : {}) });
      }
      if (bytes > limits.taskBytes) throw fail(413, 'too_large', `一次最多同步 ${Math.round(limits.taskBytes / 1024 ** 2)} MB。`);
      const target = await store.check(account, bytes);
      if (stopping.signal.aborted) throw fail(503, 'interrupted', '同步服务正在停止。');
      const task = { version: 1, id: body.id, digest, account, target, sessionId: body.sessionId, state: 'queued', createdAt: new Date().toISOString(), updatedAt: null, manifest: null, files: checked };
      await save(task); tasks.set(task.id, task);
      enqueue(task); await prune(account);
      return task;
    })();
    creating.set(body.id, { digest, promise }); promise.catch(() => {});
    try { return { task: view(await promise), created: true }; } finally { creating.delete(body.id); }
  }
  async function retry(account, id) {
    const task = owned(account, id);
    if (ACTIVE.has(task.state) || task.state === 'completed') return view(task);   // pressing 重试 twice is one retry
    task.state = 'queued';
    for (const file of task.files) if (file.state !== 'synced') { file.state = 'pending'; file.error = null; }
    await save(task); enqueue(task);
    return view(task);
  }
  async function prune(account) {
    const finished = [...tasks.values()].filter(task => task.account === account && !ACTIVE.has(task.state)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const task of finished.slice(KEEP_TASKS)) { tasks.delete(task.id); await fsp.rm(fileOf(task.id), { force: true }); }
  }
  function enqueue(task) {
    const before = workers.get(task.account) || Promise.resolve();
    workers.set(task.account, before.then(() => run(task)).catch(async error => {
      log(`task ${task.id} stopped (${errorCode(error)})`);
      progress.delete(task.id);
      try { await interrupt(task); } catch (saveError) { log(`task ${task.id} state not saved (${errorCode(saveError)})`); }
    }));
  }

  async function run(task) {
    const { signal } = stopping;
    if (signal.aborted) return interrupt(task);
    const exchange = exchanges.get(task.account);
    const failFile = (file, error) => {
      if (signal.aborted) return;
      if (!error.status) log(`task ${task.id} file error (${errorCode(error)})`);
      file.state = error.code === 'conflict' ? 'conflict' : 'failed';
      file.error = error.status ? { code: error.code, message: error.message } : { code: 'internal', message: '同步服务读取或保存时出错。' };
    };
    // 1. Hash the confirmed versions and write the manifest before the first byte leaves.
    task.state = 'preparing'; await save(task);
    for (const file of task.files.filter(item => item.state === 'pending' && !item.sha256)) {
      try { file.sha256 = (await exchange.hash(file.path, { version: file.version, signal })).sha256; } catch (error) { failFile(file, error); }
      if (signal.aborted) return interrupt(task);
    }
    task.manifest = { version: 1, taskId: task.id, sessionId: task.sessionId, account: task.account, createdAt: task.createdAt,
      files: task.files.filter(file => file.sha256).map(({ path: name, size, sha256 }) => ({ path: name, size, sha256 })) };
    // 2. Upload one file at a time.
    task.state = 'uploading'; await save(task);
    const folders = new Set();
    for (const [index, file] of task.files.entries()) {
      if (file.state !== 'pending') continue;
      file.state = 'uploading'; await save(task);
      for (let attempt = 0; ; attempt++) {
        try { await upload(task, file, index, { exchange, folders, signal }); file.state = 'synced'; file.error = null; file.syncedAt = new Date().toISOString(); synced.record(task, file); break; }
        catch (error) {
          if (signal.aborted) break;
          if (error.retryable && attempt < retryDelays.length) { progress.delete(task.id); await sleep(retryDelays[attempt], null, { signal }).catch(() => {}); if (signal.aborted) break; continue; }
          failFile(file, error); break;
        }
      }
      progress.delete(task.id);
      if (signal.aborted) { await synced.save(); return interrupt(task); }
      await save(task);
    }
    await synced.save();
    const done = count(task, 'synced');
    task.state = done === task.files.length ? 'completed' : done ? 'partial' : 'failed';
    await save(task);
    log(`task ${task.id} ${task.state}: ${done}/${task.files.length} files`);
  }

  async function upload(task, file, index, { exchange, folders, signal }) {
    // A disk or NAS exchanged since the confirmation is not the place the user agreed to.
    if (await store.check(task.account) !== task.target) throw fail(409, 'target_changed', '目标文件夹已更换，请重新选择文件并确认。');
    await store.save({ account: task.account, file, temporaryName: `cw-upload-${task.id}-${index}.part`, folders, signal, previous: synced.get(task.account, file.path, task.target),
      read: consume => exchange.read(file.path, { version: file.version, sha256: file.sha256, signal, onBytes: bytes => progress.set(task.id, bytes) }, consume) });
  }

  return {
    create, retry,
    get: (account, id) => view(owned(account, id)),
    list: account => [...tasks.values()].filter(task => task.account === account).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20).map(task => view(task, { files: false })),
    // For the page: is this version at the target already, or a newer version of a file synced before?
    async compare(account, files) {
      const target = await store.target(account).catch(() => null);
      return Promise.all(files.map(async file => {
        const last = target && synced.get(account, file.path, target);
        const there = Boolean(last) && await store.present(account, file.path, last.size);
        const same = there && last.version === file.version;
        return { ...file, synced: same, sha256: same ? last.sha256 : null, update: there && last.version !== file.version && store.replaces };
      }));
    },
    busy: account => creating.size > 0 || [...tasks.values()].some(task => task.account === account && ACTIVE.has(task.state)),
    // Did this service put the file with this path and size at the target?
    async sent(account, file) { const target = await store.target(account).catch(() => null); return Boolean(target) && synced.get(account, file.path, target)?.size === file.size; },
    async idle() { await Promise.all(workers.values()); },
    async stop() { stopping.abort(); await Promise.all(workers.values()); },
  };
}
