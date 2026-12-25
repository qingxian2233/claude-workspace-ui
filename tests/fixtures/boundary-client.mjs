// Runs inside a gateway container (docker exec -i … node --input-type=module -): what a browser would do.
// Settings come as JSON in CW_CLIENT: { account, key, file, directory, and for WebDAV username, password }.
// tests/nas-integration.cjs runs it without Docker too, with { port }. fromNas: a file to fetch from the NAS folder;
// readOnly: the inbox is mounted read-only, as in the containers.
const { fromNas, readOnly, account, key, username, password, file, directory, port = 8080 } = JSON.parse(process.env.CW_CLIENT); const origin = `http://127.0.0.1:${port}`; let cookie = '';
const call = async (method, url, data) => {
  const response = await fetch(origin + url, { method, headers: { 'X-Workspace-Request': '1', Origin: origin, Cookie: cookie, ...(data ? { 'Content-Type': 'application/json' } : {}) }, body: data ? JSON.stringify(data) : undefined });
  const body = await response.json(); if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${body.error}`);
  if (url === '/api/login') cookie = response.headers.get('set-cookie').split(';')[0];
  return body;
};
await call('POST', '/api/login', { account, key });
const status = await call('GET', '/api/nas/status'); if (status.account !== account || status.target.directory !== directory || status.problem) throw new Error('wrong mapping: ' + JSON.stringify([status.target, status.problem]));
if (username) { await call('PUT', '/api/nas/credentials', { username, password }); await call('POST', '/api/nas/test', {}); }
const { files } = await call('GET', '/api/nas/files'); if (files.length !== 1 || files[0].path !== file) throw new Error('unexpected exchange folder: ' + JSON.stringify(files.map(item => item.path)));
const id = crypto.randomUUID(); await call('POST', '/api/nas/tasks', { id, sessionId: null, confirmed: true, files: files.map(({ path, version }) => ({ path, version })) });
for (let tries = 0; ; tries++) {
  const task = await call('GET', '/api/nas/tasks/' + id); if (task.state === 'completed') break;
  if (tries > 100 || ['failed', 'partial', 'interrupted'].includes(task.state)) throw new Error('task ' + task.state + ': ' + JSON.stringify(task.files));
  await new Promise(resolve => setTimeout(resolve, 200));
}
const held = async () => (await call('GET', '/api/exchange/held')).items; const before = (await held()).length;   // the second kind of target finds the file of the first
const synced = (await call('GET', '/api/nas/files')).files.map(({ path, version, sha256 }) => ({ path, version, sha256 }));
const { removed } = await call('POST', '/api/exchange/clean', { files: synced }); if (removed.length !== files.length) throw new Error('the outbox still holds a synced file');
// Held, then restored under its own name and taken out again.
let items = await held();
if (items.length !== before + 1 || items[0].path !== file || items[0].changed) throw new Error('unexpected held files: ' + JSON.stringify(items));
const back = await call('POST', '/api/exchange/held/restore', { ids: [items[0].id] }); if (back.restored[0]?.path !== file || (await held()).length !== before) throw new Error('not restored: ' + JSON.stringify(back));
const [again] = (await call('GET', '/api/nas/files')).files;   // the same content, but a new version
await call('POST', '/api/exchange/clean', { files: [{ path: file, version: again.version, sha256: synced[0].sha256 }] }); items = await held();
if (items.length !== before + 1 || items[0].changed) throw new Error('not held: ' + JSON.stringify(items));
console.log(`PASS: ${account} logged in and synced ${file} to ${directory}; taking out and restoring work.`);
if (fromNas) {
  let listing; for (let tries = 0; ; tries++) { listing = await call('GET', '/api/nas/inbox/files'); if (!listing.rejected.some(item => item.settling)) break; if (tries > 40) throw new Error('never settles'); await new Promise(resolve => setTimeout(resolve, 500)); }
  const found = listing.files.find(item => item.path === fromNas); if (!found) throw new Error('not listed: ' + JSON.stringify(listing));
  const task = { id: crypto.randomUUID(), sessionId: null, confirmed: true, files: [{ path: found.path, version: found.version }] }; await call('POST', '/api/nas/inbox/tasks', task);
  for (let tries = 0; ; tries++) { const { state, files: items } = await call('GET', '/api/nas/inbox/tasks/' + task.id); if (state === 'completed') break; if (tries > 100 || !['queued', 'preparing', 'uploading'].includes(state)) throw new Error('fetch ' + state + ': ' + JSON.stringify(items)); await new Promise(resolve => setTimeout(resolve, 200)); }
  const { content } = await call('GET', '/api/file?path=' + encodeURIComponent('inbox/' + fromNas)); if (content.trim() !== 'for ' + account) throw new Error('wrong content in the inbox: ' + content);
  if (readOnly) for (const [method, url, data] of [['POST', '/api/files/trash', { paths: ['inbox/' + fromNas] }], ['DELETE', '/api/file?path=inbox/' + fromNas], ['POST', '/api/folders', { path: 'inbox/x' }]]) {
    const error = await call(method, url, data).then(() => null, reason => reason); if (!/: 403 .*只读/.test(error?.message || '')) throw new Error(`${method} ${url} in the inbox: ${error?.message || 'accepted'}`);
  }
  const { inbox } = await call('GET', '/api/nas/inbox/files'); const gone = await call('POST', '/api/nas/inbox/remove', { files: inbox.items.map(({ path, version }) => ({ path, version })) }); if (gone.removed.length !== 1) throw new Error('not removed: ' + JSON.stringify(gone));
  if (!(await call('GET', '/api/nas/inbox/files')).files.some(item => item.path === fromNas)) throw new Error('the original on the NAS is gone');
  console.log(`PASS: ${account} fetched ${fromNas} from the NAS folder into the inbox and removed the copy; the original is still there.`);
}
