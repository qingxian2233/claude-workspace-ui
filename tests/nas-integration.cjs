// The whole NAS path on this machine: browser requests → the real gateway → the real workspace backend (login,
// marks) and the real nas-sync process → a fake WebDAV server, then → a local folder. Fake Claude CLI, no Docker, no real NAS.
// Usage: node tests/nas-integration.cjs [results.json] [port]     Needs tmux, openssl and node_modules (ws).
// With CW_PLAYWRIGHT=<playwright module> it also drives the page and, with CW_SHOTS=<folder>, saves screenshots.
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto'); const { spawn } = require('child_process');
const assert = require('assert/strict');
const { startStack, repo } = require('./e2e/harness.cjs');
const WebSocket = require(path.join(process.env.CW_NODE_MODULES || path.join(repo, 'node_modules'), 'ws'));
const out = process.argv[2]; const port = Number(process.argv[3] || 18670); const results = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label, timeout = 10000) => { const end = Date.now() + timeout; for (;;) { const value = await probe(); if (value) return value; if (Date.now() > end) throw new Error('timeout: ' + label); await sleep(40); } };
async function step(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ test: name, pass: true, ms: Date.now() - started }); console.log('PASS ', name); }
  catch (error) { results.push({ test: name, pass: false, error: String(error.stack).split('\n').slice(0, 4).join(' | ') }); console.log('FAIL ', name, '\n    ', String(error.stack).split('\n').slice(0, 5).join('\n     ')); }
}
const LOGIN = { username: 'sync-user', password: 'Integration-pw-7Q' };

(async () => {
  const { certificate, startWebDav } = await import('./fixtures/fake-webdav.mjs');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-nasint-'))); const children = [];
  const stack = await startStack({ port, label: 'nas', env: { FAKE_EXIT_DELAY_MS: '100' } });
  const second = await startStack({ port: port + 2, label: 'nas2', env: { WEB_ACCOUNT_NAME: 'friend' } });   // the other person's own workspace
  const exchange2 = path.join(second.workspace, 'exchange'); fs.mkdirSync(exchange2);
  const exchange = path.join(stack.workspace, 'exchange'); fs.mkdirSync(exchange);
  const nas = await startWebDav({ ...(await certificate(base)), ...LOGIN }); const key = crypto.randomBytes(32).toString('hex');
  const nasSocket = path.join(base, 'nas.sock'); const nasSocket2 = path.join(base, 'nas2.sock'); const optionsFile = path.join(base, 'options.json'); let nasLog = ''; let gatewayLog = '';
  fs.writeFileSync(optionsFile, JSON.stringify({ endpoint: { origin: `https://nas.test:${nas.port}`, host: `nas.test:${nas.port}`, hostname: 'nas.test', port: nas.port, addresses: ['127.0.0.1'], base: ['dav'], ca: fs.readFileSync(path.join(base, 'tls.crt'), 'utf8') },
    accounts: { owner: { remoteDir: ['workspace', 'owner'], exchangeDir: exchange, socketPath: nasSocket }, friend: { remoteDir: ['workspace', 'friend'], exchangeDir: exchange2, socketPath: nasSocket2 } },
    stateDir: path.join(base, 'state'), limits: { fileBytes: 64 * 1024 ** 2, taskBytes: 256 * 1024 ** 2, taskFiles: 100 } }));
  const gatewayPort = port + 1; const origin = `http://127.0.0.1:${gatewayPort}`;
  const origin2 = `http://127.0.0.1:${port + 3}`;
  for (const [listen, workspace, socket] of [[gatewayPort, stack, nasSocket], [port + 3, second, nasSocket2]]) {
    const gateway = spawn(process.execPath, [path.join(repo, 'deploy/gateway.mjs')], { env: { PATH: process.env.PATH, PORT: String(listen), WEB_SOCKET: path.join(workspace.base, 'run/http.sock'), NAS_SOCKET: socket }, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(gateway);
    for (const stream of [gateway.stdout, gateway.stderr]) stream.on('data', chunk => { gatewayLog += chunk; });
  }
  let service;
  async function startNas() {
    for (const socket of [nasSocket, nasSocket2]) fs.rmSync(socket, { force: true });
    service = spawn(process.execPath, [path.join(repo, 'tests/fixtures/run-nas-sync.mjs'), optionsFile], { env: { PATH: process.env.PATH, NAS_KEY_FD: '3' }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }); children.push(service);
    // Folder mode never reads the key, so this pipe may break when the service stops.
    service.stdio[3].on('error', () => {}); service.stdio[3].end(key + '\n'); for (const stream of [service.stdout, service.stderr]) stream.on('data', chunk => { nasLog += chunk; });
    await until(() => fs.existsSync(nasSocket) && fs.existsSync(nasSocket2), 'nas-sync sockets');
  }
  let cookie = '';
  const call = async (method, url, data, headers = {}) => {
    const response = await fetch(origin + url, { method, headers: { 'X-Workspace-Request': '1', Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: data ? JSON.stringify(data) : undefined });
    const text = await response.text(); return { status: response.status, text, body: JSON.parse(text), headers: response.headers };
  };
  const chat = (id, cursor = '') => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${gatewayPort}/ws?chat=${id}${cursor}`, { headers: { Cookie: cookie, Origin: origin } }); ws.frames = [];
    ws.on('message', raw => ws.frames.push(JSON.parse(raw))); ws.on('error', reject); ws.on('open', () => until(() => ws.frames.some(frame => frame.type === 'synced'), 'synced').then(() => resolve(ws), reject));
  });
  const say = (ws, text) => ws.send(JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), text, attachments: [] }));
  const marks = async () => (await call('GET', '/api/exchange/marks')).body.marks;
  const idle = async id => (await call('GET', '/api/sessions')).body.find(item => item.id === id).status.activity === 'idle';
  try {
    await until(() => (gatewayLog.match(/listening/g) || []).length === 2, 'gateways');
    await step('没有登录：NAS 接口全部 401；自称的账号头无效', async () => {
      assert.equal((await call('GET', '/api/nas/status')).status, 401); assert.equal((await call('GET', '/api/nas/status', undefined, { 'X-Workspace-Account': 'owner' })).status, 401);
      assert.equal((await call('GET', '/api/nas/status', undefined, { Cookie: 'cw_session=1.a.b' })).status, 401);
    });
    const login = await call('POST', '/api/login', { account: 'owner', key: stack.key }); cookie = login.headers.get('set-cookie').split(';')[0];
    await step('没有部署 nas-sync：503，工作台其他接口照常', async () => { assert.equal((await call('GET', '/api/nas/status')).body.code, 'nas_unavailable'); assert.equal((await call('GET', '/api/info')).status, 200); });
    await step('gateway 转发：登录 cookie 和伪造的账号头都不会到达 nas-sync', async () => {
      let seen; const probe = require('http').createServer((req, res) => { seen = req.headers; req.resume(); res.end('{}'); }); await new Promise(resolve => probe.listen(nasSocket, resolve));
      await call('GET', '/api/nas/status', undefined, { 'X-Workspace-Account': 'someone-else', Authorization: 'Basic eA==' }); probe.closeAllConnections(); await new Promise(resolve => probe.close(resolve));
      assert.equal(seen['x-workspace-account'], undefined); assert.equal(seen.cookie, undefined); assert.equal(seen.authorization, undefined);
    });
    await startNas();
    await step('经 gateway 配置凭据并测试；工作区后端没有 NAS 接口', async () => {
      const saved = await call('PUT', '/api/nas/credentials', LOGIN); assert.equal(saved.status, 200, saved.text); assert.equal((await call('POST', '/api/nas/test', {})).body.ok, true);
      assert.equal((await call('PUT', '/api/nas/credentials', LOGIN, { Origin: 'https://evil.test' })).status, 403);
      const direct = await fetch(stack.origin + '/api/nas/status', { headers: { Cookie: cookie } }); assert.equal(direct.status, 404, 'the workspace backend itself has no NAS interface');
    });
    const conv = (await call('POST', '/api/sessions', { kind: 'chat', name: '整理报告', permissionMode: 'default' })).body; let ws = await chat(conv.id);
    let cursor;
    await step('对话完成 → 只出现待同步标记，不上传；浏览器断线不产生标记', async () => {
      say(ws, '[slow 2] 写报告'); await until(async () => !(await idle(conv.id)), 'busy'); fs.writeFileSync(path.join(exchange, 'report.md'), '# 报告\n');
      ws.terminate(); await sleep(300); assert.deepEqual(await marks(), [], 'a dropped browser is not the end of the turn');
      const [mark] = await until(async () => { const list = await marks(); return list.length && list; }, 'mark'); assert.equal(mark.sessionId, conv.id); assert.equal(mark.outcome, 'completed'); assert.deepEqual(mark.files, ['report.md']);
      assert.equal(nas.uploads().length, 0); assert.deepEqual((await call('GET', '/api/nas/tasks')).body.tasks, []);
    });
    await step('断线续传（现有机制）：带 epoch/after 重连只补发缺少的事件，不重新加载历史', async () => {
      ws = await chat(conv.id); const synced = ws.frames.find(frame => frame.type === 'synced'); cursor = `&epoch=${synced.epoch}&after=${synced.cursor}`; ws.terminate();
      ws = await chat(conv.id, cursor); assert.equal(ws.frames[0].resume, true); assert.ok(!ws.frames.some(frame => frame.type === 'history' || frame.type === 'sdk'));
    });
    await step('用户确认 → 上传到固定目录，清单带会话 ID', async () => {
      const { files } = (await call('GET', '/api/nas/files')).body; const id = crypto.randomUUID();
      const reply = await call('POST', '/api/nas/tasks', { id, sessionId: conv.id, confirmed: true, files: files.map(({ path: name, version }) => ({ path: name, version })) }); assert.equal(reply.status, 202, reply.text);
      const task = await until(async () => { const { body } = await call('GET', '/api/nas/tasks/' + id); return body.state === 'completed' && body; }, 'completed'); assert.equal(task.manifest.sessionId, conv.id);
      assert.equal(nas.files.get('/dav/workspace/owner/report.md').toString(), '# 报告\n');
    });
    await step('Claude 进程异常退出：不标记', async () => {
      const before = JSON.stringify(await marks()); say(ws, '[slow 20] 会被杀掉'); await until(async () => !(await idle(conv.id)), 'busy'); fs.writeFileSync(path.join(exchange, 'half.md'), 'half');
      const { pid } = stack.log().filter(item => item.event === 'spawn' && item.tid === conv.claudeSessionId).at(-1); process.kill(pid, 'SIGKILL'); await until(() => idle(conv.id), 'idle'); await sleep(200);
      assert.equal(JSON.stringify(await marks()), before);
    });
    await step('两个工作区账号：各自登录、各自凭据、各自固定目录；拿对方的登录或请求头都进不去', async () => {
      assert.equal((await fetch(origin2 + '/api/nas/status', { headers: { Cookie: cookie } })).status, 401, "the first account's login is worth nothing at the second gateway");
      const reply = await fetch(origin2 + '/api/login', { method: 'POST', headers: { 'X-Workspace-Request': '1', Origin: origin2, 'Content-Type': 'application/json' }, body: JSON.stringify({ account: 'friend', key: second.key }) }); const cookie2 = reply.headers.get('set-cookie').split(';')[0];
      const other = async (method, url, data) => { const response = await fetch(origin2 + '/api/nas/' + url, { method, headers: { 'X-Workspace-Request': '1', 'X-Workspace-Account': 'owner', Origin: origin2, Cookie: cookie2, ...(data ? { 'Content-Type': 'application/json' } : {}) }, body: data ? JSON.stringify(data) : undefined }); return { status: response.status, body: await response.json() }; };
      const status = (await other('GET', 'status')).body; assert.equal(status.account, 'friend'); assert.equal(status.target.directory, '/dav/workspace/friend'); assert.equal(status.credentials.configured, false);
      const [owners] = (await call('GET', '/api/nas/tasks')).body.tasks; assert.equal((await other('GET', 'tasks/' + owners.id)).status, 404); assert.deepEqual((await other('GET', 'files')).body.files, []);
      assert.equal((await other('PUT', 'credentials', LOGIN)).status, 200); fs.writeFileSync(path.join(exchange2, 'report.md'), 'friend report'); const [file] = (await other('GET', 'files')).body.files; const id = crypto.randomUUID();
      assert.equal((await other('POST', 'tasks', { id, sessionId: null, confirmed: true, files: [{ path: file.path, version: file.version }] })).status, 202); await until(async () => (await other('GET', 'tasks/' + id)).body.state === 'completed', 'completed');
      assert.equal(nas.files.get('/dav/workspace/friend/report.md').toString(), 'friend report'); assert.equal(nas.files.get('/dav/workspace/owner/report.md').toString(), '# 报告\n'); assert.equal((await call('GET', '/api/nas/tasks/' + id)).status, 404);
    });
    if (process.env.CW_PLAYWRIGHT) await require('./nas-page.cjs').webdav({ step, origin, stack, nas, exchange, conv, call, until, LOGIN, shots: process.env.CW_SHOTS });
    // The same workspaces with the other kind of target: one shared folder of this machine, a subfolder per account.
    const shared = path.join(base, 'public'); const library = name => path.join(shared, name);
    service.kill('SIGTERM'); await new Promise(resolve => service.once('exit', resolve));
    for (const name of ['owner', 'friend']) { fs.mkdirSync(library(name), { recursive: true }); fs.writeFileSync(path.join(library(name), '.claude-sync-target'), crypto.randomUUID()); }
    const inboxes = { owner: path.join(stack.workspace, 'inbox'), friend: path.join(second.workspace, 'inbox') }; for (const folder of Object.values(inboxes)) fs.mkdirSync(folder);
    const options = JSON.parse(fs.readFileSync(optionsFile, 'utf8')); fs.writeFileSync(optionsFile, JSON.stringify({ ...options, mode: 'folder', stateDir: path.join(base, 'state/folder'), accounts: Object.fromEntries(Object.entries(options.accounts).map(([name, item]) => [name, { ...item, folder: library(name), label: '/mnt/nas/public/' + name, inboxDir: inboxes[name] }])), settle: 300 }));
    await startNas();
    await step('本机文件夹：确认后写入账号自己的文件夹；确认成功的版本才从 exchange 移走，改过的留下', async () => {
      assert.equal((await call('GET', '/api/nas/status')).body.target.directory, '/mnt/nas/public/owner'); fs.writeFileSync(path.join(exchange, 'local.md'), 'v1'); fs.writeFileSync(path.join(exchange, 'later.md'), 'v1');
      const files = (await call('GET', '/api/nas/files')).body.files.filter(file => ['local.md', 'later.md'].includes(file.path)).map(({ path: name, version }) => ({ path: name, version })); const id = crypto.randomUUID();
      assert.equal((await call('POST', '/api/nas/tasks', { id, sessionId: null, confirmed: true, files })).status, 202); await until(async () => (await call('GET', '/api/nas/tasks/' + id)).body.state === 'completed', 'completed'); const synced = (await call('GET', '/api/nas/tasks/' + id)).body.files.map(({ path: name, version, sha256 }) => ({ path: name, version, sha256 }));
      assert.equal(fs.readFileSync(path.join(library('owner'), 'local.md'), 'utf8'), 'v1'); assert.deepEqual(fs.readdirSync(library('friend')), ['.claude-sync-target']);
      fs.writeFileSync(path.join(exchange, 'later.md'), 'v2'); assert.deepEqual((await call('POST', '/api/exchange/clean', { files: synced })).body, { removed: ['local.md'], kept: ['later.md'] }); assert.equal((await call('POST', '/api/exchange/clean', { files: 'x' })).status, 400);
      assert.equal(fs.existsSync(path.join(exchange, 'local.md')), false); let { items, bytes } = (await call('GET', '/api/exchange/held')).body; assert.deepEqual([items.length, items[0].path, items[0].changed, bytes], [1, 'local.md', false, 2]);
      for (const [method, url] of [['POST', '/api/exchange/held/purge'], ['DELETE', '/api/exchange/held']]) assert.equal((await call(method, url, { items: [{ id: items[0].id, version: 'x', changed: false }] })).status, 404, 'nothing deletes held files');
      assert.deepEqual((await call('POST', '/api/exchange/held/restore', { ids: [items[0].id] })).body.restored[0].path, 'local.md'); assert.equal(fs.readFileSync(path.join(exchange, 'local.md'), 'utf8'), 'v1'); const [again] = (await call('GET', '/api/nas/files')).body.files.filter(file => file.path === 'local.md'); assert.equal(again.synced, false, 'restoring makes a new version; the content is checked again when synced'); fs.rmSync(path.join(exchange, 'local.md')); assert.equal((await call('GET', '/api/nas/files')).body.files.find(file => file.path === 'later.md').update, true); fs.rmSync(path.join(exchange, 'later.md'));
    });
    await step('对话运行时不能开始同步（gateway 拦截）；停止或完成后可以', async () => {
      const running = (await call('POST', '/api/sessions', { kind: 'chat', name: '运行中', permissionMode: 'default' })).body; const socket = await chat(running.id); fs.writeFileSync(path.join(exchange, 'during.md'), 'd'); say(socket, '[slow 2] 还在写'); await until(async () => !(await idle(running.id)), 'busy');
      const [file] = (await call('GET', '/api/nas/files')).body.files.filter(item => item.path === 'during.md'); const request = { id: crypto.randomUUID(), sessionId: null, confirmed: true, files: [{ path: file.path, version: file.version }] };
      for (const url of ['/api/nas/tasks', '/api/nas/tasks?x=1']) { const reply = await call('POST', url, request); assert.equal(reply.status, 409); assert.equal(reply.body.code, 'conversation_running'); } assert.equal(fs.existsSync(path.join(library('owner'), 'during.md')), false);
      await until(() => idle(running.id), 'idle'); assert.equal((await call('POST', '/api/nas/tasks', request)).status, 202); await until(() => fs.existsSync(path.join(library('owner'), 'during.md')), 'synced'); socket.close(); fs.rmSync(path.join(exchange, 'during.md')); await call('POST', '/api/exchange/marks/dismiss', { sessionId: running.id });
    });
    await step('从 NAS 取资料：经过 gateway，确认后复制到自己工作区的 inbox，Claude 的文件接口读得到；对话运行时也能取；没登录不行', async () => {
      fs.mkdirSync(path.join(library('owner'), '资料')); fs.writeFileSync(path.join(library('owner'), '资料/大纲.md'), '第一章'); await sleep(350); const running = (await call('POST', '/api/sessions', { kind: 'chat', name: '取资料', permissionMode: 'default' })).body; const socket = await chat(running.id); say(socket, '[slow 1] 忙'); await until(async () => !(await idle(running.id)), 'busy');
      const { files } = (await call('GET', '/api/nas/inbox/files')).body; const file = files.find(item => item.path === '资料/大纲.md'); assert.equal(files.find(item => item.path === 'local.md').fromSync, true); const request = { id: crypto.randomUUID(), sessionId: null, confirmed: true, files: [{ path: file.path, version: file.version }] };
      assert.equal(fs.existsSync(path.join(inboxes.owner, '资料')), false); const kept = cookie; cookie = ''; assert.equal((await call('POST', '/api/nas/inbox/tasks', request)).status, 401); cookie = kept; assert.equal((await call('POST', '/api/nas/inbox/tasks', request, { Origin: 'http://evil.test' })).status, 403);
      assert.equal((await call('POST', '/api/nas/inbox/tasks', request)).status, 202); await until(async () => (await call('GET', '/api/nas/inbox/tasks/' + request.id)).body.state === 'completed', 'fetched'); assert.equal((await call('GET', '/api/file?path=' + encodeURIComponent('inbox/资料/大纲.md'))).body.content, '第一章'); assert.deepEqual(fs.readdirSync(inboxes.friend), []);
      await until(() => idle(running.id), 'idle'); socket.close(); const { inbox } = (await call('GET', '/api/nas/inbox/files')).body; assert.deepEqual((await call('POST', '/api/nas/inbox/remove', { files: inbox.items.map(({ path: name, version }) => ({ path: name, version })) })).body.removed, ['资料/大纲.md']); assert.equal(fs.readFileSync(path.join(library('owner'), '资料/大纲.md'), 'utf8'), '第一章'); fs.rmSync(path.join(library('owner'), '资料'), { recursive: true });
    });
    await step('真实容器测试用的客户端脚本：另一个账号登录、同步、移走、恢复、再移走，再从 NAS 取资料', async () => {
      fs.rmSync(path.join(exchange2, 'report.md'), { force: true }); fs.writeFileSync(path.join(exchange2, 'friend.txt'), 'from friend'); const settings = { port: port + 3, account: 'friend', key: second.key, file: 'friend.txt', directory: '/mnt/nas/public/friend', fromNas: 'material.txt' }; fs.writeFileSync(path.join(library('friend'), 'material.txt'), 'for friend');
      const client = spawn(process.execPath, ['--input-type=module', '-'], { env: { PATH: process.env.PATH, CW_CLIENT: JSON.stringify(settings) }, stdio: ['pipe', 'pipe', 'pipe'] }); let output = ''; for (const stream of [client.stdout, client.stderr]) stream.on('data', chunk => { output += chunk; });
      client.stdin.end(fs.readFileSync(path.join(repo, 'tests/fixtures/boundary-client.mjs'))); const code = await new Promise(resolve => client.once('close', resolve)); assert.equal(code, 0, output); assert.match(output, /^PASS: friend[^]*PASS: friend fetched material\.txt/);
      assert.equal(fs.readFileSync(path.join(library('friend'), 'friend.txt'), 'utf8'), 'from friend'); const [holder] = fs.readdirSync(path.join(exchange2, '.synced')); assert.equal(fs.readFileSync(path.join(exchange2, '.synced', holder, 'file'), 'utf8'), 'from friend'); assert.deepEqual(fs.readdirSync(exchange2), ['.synced']); assert.equal(fs.existsSync(path.join(library('owner'), 'friend.txt')), false);
    });
    if (process.env.CW_PLAYWRIGHT) await require('./nas-page.cjs').folder({ step, origin, stack, exchange, library, inbox: inboxes.owner, until, shots: process.env.CW_SHOTS });
    await step('服务重启时正在进行的一轮：不标记；任何日志、状态、会话文件里都没有凭据', async () => {
      await call('POST', '/api/exchange/marks/dismiss', { sessionId: conv.id }); const other = (await call('POST', '/api/sessions', { kind: 'chat', name: '重启', permissionMode: 'default' })).body;
      const socket = await chat(other.id); say(socket, '[slow 20] 重启前'); await until(async () => !(await idle(other.id)), 'busy'); fs.writeFileSync(path.join(exchange, 'cut.md'), 'cut');
      await stack.stop(); assert.ok(!fs.readFileSync(path.join(stack.base, 'state/exchange-marks.json'), 'utf8').includes(other.id));
      const secrets = [LOGIN.password, LOGIN.username, Buffer.from(`${LOGIN.username}:${LOGIN.password}`).toString('base64'), key];
      const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : entry.isFile() ? [path.join(dir, entry.name)] : []));
      const places = [['nas-sync log', nasLog], ['gateway log', gatewayLog], ['workspace log', stack.output()], ...['home', 'state', 'workspace', 'fake.jsonl'].flatMap(name => { const full = path.join(stack.base, name); return (fs.statSync(full).isDirectory() ? walk(full) : [full]).map(file => [file, fs.readFileSync(file, 'utf8')]); }), ...walk(path.join(base, 'state')).map(file => [file, fs.readFileSync(file, 'utf8')])];
      assert.match(nasLog, /credentials replaced/); assert.ok(places.length > 8, 'files searched: ' + places.map(([where]) => where).join(' '));
      for (const [where, text] of places) for (const secret of secrets) assert.ok(!text.includes(secret), 'secret found in ' + where);
      assert.ok(!Object.keys(process.env).some(name => process.env[name].includes(LOGIN.password)));
    });
  } finally {
    for (const child of children) child.kill('SIGKILL'); nas.close(); await stack.stop(); await second.stop(); fs.rmSync(second.base, { recursive: true, force: true }); fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(stack.base, { recursive: true, force: true });
  }
  const failed = results.filter(item => !item.pass).length; if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(results, null, 2)); }
  console.log(`\n${results.length - failed}/${results.length} passed`); process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
