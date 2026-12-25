// The packaged client on this machine: build the ZIP, unpack it, start it from there and use it like a browser would,
// against the real backend and gateways. ssh is replaced by tests/fixtures/fake-ssh.mjs.
// Usage: node tests/client.cjs [results.json] [port]     Needs tmux and node_modules (ws).
// CW_SSH=<ssh> CW_SSHD=<sshd>: repeat the main path through real OpenSSH (own keys and port, no system configuration).
// CW_PLAYWRIGHT=<playwright module> [CW_CHROME=<binary>] [CW_SHOTS=<folder>]: also drive the page.
const fs = require('fs'); const os = require('os'); const path = require('path'); const net = require('net'); const http = require('http'); const zlib = require('zlib');
const crypto = require('crypto'); const assert = require('assert/strict'); const { spawn, execFileSync, spawnSync } = require('child_process');
const { startStack, repo } = require('./e2e/harness.cjs');
const WebSocket = require(path.join(process.env.CW_NODE_MODULES || path.join(repo, 'node_modules'), 'ws'));
const out = process.argv[2]; const port = Number(process.argv[3] || 18760); const results = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label, timeout = 15000) => { const end = Date.now() + timeout; for (;;) { const value = await probe(); if (value) return value; if (Date.now() > end) throw new Error('timeout: ' + label); await sleep(40); } };
async function step(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ test: name, pass: true, ms: Date.now() - started }); console.log('PASS ', name); }
  catch (error) { results.push({ test: name, pass: false, error: String(error.stack).split('\n').slice(0, 4).join(' | ') }); console.log('FAIL ', name, '\n    ', String(error.stack).split('\n').slice(0, 6).join('\n     ')); }
}
function unzip(file) {
  const data = fs.readFileSync(file); const end = data.lastIndexOf('PK\x05\x06', undefined, 'latin1'); const list = [];
  for (let i = 0, at = data.readUInt32LE(end + 16); i < data.readUInt16LE(end + 10); i++) {
    const size = data.readUInt16LE(at + 28); const name = data.toString('utf8', at + 46, at + 46 + size); const start = data.readUInt32LE(at + 42);
    const from = start + 30 + data.readUInt16LE(start + 26); const body = zlib.inflateRawSync(data.subarray(from, from + data.readUInt32LE(at + 20)));
    if (zlib.crc32) assert.equal(zlib.crc32(body), data.readUInt32LE(at + 16), 'crc of ' + name);
    list.push({ name, body, mode: data.readUInt32LE(at + 38) >>> 16 }); at += 46 + size;
  }
  return list;
}
const listening = number => new Promise(resolve => { const socket = net.connect(number, '127.0.0.1'); socket.on('connect', () => { socket.destroy(); resolve(true); }); socket.on('error', () => resolve(false)); });
const running = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

(async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-client-'))); const children = [];
  const localPort = port + 5; const tunnelPort = port + 6; const serverPort = port + 7; const origin = `http://127.0.0.1:${localPort}`;
  const { createLocalServer } = await import('../client/local-server.mjs');
  const { sshArguments } = await import('../client/tunnel.mjs');

  // The package, unpacked into a folder with a space and non-ASCII characters.
  const zip = path.join(base, 'client.zip'); execFileSync(process.execPath, [path.join(repo, 'client/build.mjs'), zip], { stdio: 'ignore' });
  const files = unzip(zip); const app = path.join(base, '我的 客户端', 'claude-workspace');
  for (const { name, body, mode } of files) { const target = path.join(path.dirname(app), name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, body, { mode }); }

  // ssh from PATH: a wrapper that notes its pid, then becomes the stand-in or the real one.
  const bin = path.join(base, 'bin'); fs.mkdirSync(bin); const pidFile = path.join(base, 'ssh.pid'); const modeFile = path.join(base, 'mode'); const sshLog = path.join(base, 'ssh.log');
  const useSsh = command => { fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho $$ > '${pidFile}'\nexec ${command} "$@"\n`, { mode: 0o755 }); };
  useSsh(`'${process.execPath}' '${path.join(repo, 'tests/fixtures/fake-ssh.mjs')}'`); fs.writeFileSync(sshLog, '');
  const mode = value => fs.writeFileSync(modeFile, value); mode('ok');
  const sshPid = () => Number(fs.readFileSync(pidFile, 'utf8'));

  function client(args = ['--host', 'server.test', '--user', 'me', '--reconnect'], more = {}) {
    fs.rmSync(pidFile, { force: true });
    const child = spawn(process.execPath, [path.join(app, 'claude-workspace.mjs'), ...args, '--no-open', ...(more.bare ? [] : ['--local-port', String(localPort), '--tunnel-port', String(tunnelPort), '--remote-port', String(serverPort)])],
      { cwd: base, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: `${bin}:${process.env.PATH}`, HOME: base, FAKE_SSH_FILE: modeFile, FAKE_SSH_LOG: sshLog } });
    children.push(child); child.text = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { child.text += chunk; });
    child.done = new Promise(resolve => child.on('close', code => resolve(code)));
    child.ready = () => until(() => { if (child.exitCode !== null) throw new Error('client ended: ' + child.text); return child.text.includes('已连接'); }, 'client ready');
    child.stop = async (signal = 'SIGINT') => { child.kill(signal); return child.done; };
    return child;
  }

  // The "server": a TCP relay in front of a gateway. It records every request line that arrives through the tunnel.
  const stack = await startStack({ port, label: 'client', env: { FAKE_EXIT_DELAY_MS: '100' } }); const stack2 = await startStack({ port: port + 1, label: 'client2', env: { WEB_ACCOUNT_NAME: 'friend' } });
  const sock = item => path.join(item.base, 'run/http.sock');
  const gateway = spawn(process.execPath, [path.join(repo, 'deploy/gateway.mjs')], { env: { PATH: process.env.PATH, PORT: String(port + 2), WEB_SOCKET: sock(stack), NAS_SOCKET: path.join(base, 'none.sock') }, stdio: 'ignore' }); children.push(gateway);
  await until(() => listening(port + 2), 'gateway');
  let target = { port: port + 2, host: '127.0.0.1' }; const seen = []; const relayed = new Set(); let relay;
  const openServer = () => new Promise(resolve => {
    relay = net.createServer(socket => {
      const upstream = net.connect(target); relayed.add(socket);
      socket.on('data', chunk => { for (const [, method, url] of chunk.toString('latin1').matchAll(/^([A-Z]+) (\/\S*) HTTP\/1\.1\r$/gm)) seen.push(`${method} ${url}`); });
      const close = () => { relayed.delete(socket); socket.destroy(); upstream.destroy(); };
      for (const item of [socket, upstream]) { item.on('error', close); item.on('close', close); }
      socket.pipe(upstream).pipe(socket);
    }).listen(serverPort, '127.0.0.1', resolve);
  });
  const closeServer = () => { for (const socket of relayed) socket.destroy(); return new Promise(resolve => relay.close(resolve)); };
  await openServer();

  let cookie = '';
  const call = async (method, url, data, headers = {}) => {
    const response = await fetch(origin + url, { method, redirect: 'manual', headers: { 'X-Workspace-Request': '1', ...(method === 'GET' ? {} : { Origin: origin }), ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: data ? JSON.stringify(data) : undefined });
    const text = await response.text(); let body; try { body = JSON.parse(text); } catch { /* not JSON */ } return { status: response.status, text, body, headers: response.headers };
  };
  const login = async (account, key) => { cookie = ''; const reply = await call('POST', '/api/login', { account, key }); cookie = reply.headers.getSetCookie().map(value => value.split(';')[0]).join('; '); return reply; };
  const browserLike = new http.Agent({ keepAlive: true }); browserLike.keepSocketAlive = () => false;
  // fetch() does not let us choose Host, and hides early answers and half-sent bodies.
  // Keep-alive like a browser: with "Connection: close" the line may be cut while an upload is still being sent.
  const raw = (options, body) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: localPort, agent: browserLike, ...options }, response => { let text = ''; response.on('data', chunk => { text += chunk; }); response.on('error', reject); response.on('end', () => resolve({ status: response.statusCode, text })); });
    request.on('error', reject); request.end(body);
  });
  const ws = (query, headers = {}) => new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${localPort}/ws?${query}`, { headers: { Cookie: cookie, Origin: origin, ...headers } }); socket.frames = [];
    socket.on('message', message => socket.frames.push(JSON.parse(message))); socket.on('open', () => resolve(socket));
    socket.on('unexpected-response', (_request, response) => { response.resume(); resolve({ refused: response.statusCode }); }); socket.on('error', reject);
    socket.gone = new Promise(done => socket.on('close', (code, reason) => done({ code, reason: String(reason) })));
  });
  const output = socket => socket.frames.filter(frame => frame.type === 'output').map(frame => frame.data).join('');

  // login, API, conversation, terminal, files: the same steps for the stand-in, real ssh and the account gateway.
  async function wholePath(item, account) {
    assert.equal((await login(account, 'wrong')).status, 401);
    const reply = await login(account, item.key); assert.equal(reply.status, 200); assert.match(reply.headers.getSetCookie()[0], /^cw_session=.+HttpOnly; SameSite=Strict; Path=\//);
    assert.equal((await call('GET', '/api/auth')).body.account, account); assert.equal((await call('GET', '/api/info')).body.account, account);
    const terminal = (await call('POST', '/api/sessions', { kind: 'shell', name: 't', directory: '' })).body;
    const shell = await ws(`session=${terminal.id}&cols=100&rows=30`); await until(() => shell.frames.some(frame => frame.type === 'ready'), 'terminal');
    shell.send(JSON.stringify({ type: 'input', data: 'echo $((6*7))-中文\r' })); await until(() => output(shell).includes('42-中文'), 'terminal output');
    shell.close(1000); assert.equal((await shell.gone).code, 1000); assert.equal((await call('DELETE', '/api/sessions/' + terminal.id)).status, 200);
    const content = crypto.randomBytes(20 * 1024 * 1024); const name = `up-${crypto.randomUUID()}.bin`;
    const put = await fetch(`${origin}/api/file?path=${name}`, { method: 'PUT', body: content, headers: { Origin: origin, Cookie: cookie, 'X-Workspace-Request': '1' } }); assert.equal(put.status, 200);
    const got = await fetch(`${origin}/api/file?download=1&path=${name}`, { headers: { Cookie: cookie } }); assert.equal(got.headers.get('content-length'), String(content.length)); assert.ok(Buffer.from(await got.arrayBuffer()).equals(content));
  }

  let app1;
  try {
    await step('压缩包：文件齐全，没有多余的文件、地址或密钥；macOS 脚本可执行，Windows 脚本是 CRLF', async () => {
      const names = files.map(file => file.name.replace(/^claude-workspace\//, '')); const pages = names.filter(name => name.startsWith('public/')).sort();
      const real = fs.readdirSync(path.join(repo, 'public'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.relative(repo, path.join(entry.parentPath || entry.path, entry.name)).split(path.sep).join('/')).sort();
      assert.deepEqual(pages, real);
      assert.deepEqual(names.filter(name => !name.startsWith('public/') && !name.startsWith('licenses/')).sort(), ['LICENSE', 'THIRD-PARTY-NOTICES.md', 'claude-workspace.mjs', 'local-server.mjs', 'start-macos.command', 'start-windows.cmd', 'tunnel.mjs', 'version.txt', '说明.md'].sort());
      const file = name => files.find(entry => entry.name === 'claude-workspace/' + name);
      assert.equal(file('start-macos.command').mode & 0o111, 0o111); assert.ok(!file('start-macos.command').body.includes('\r'));
      const cmd = file('start-windows.cmd').body.toString('latin1'); assert.ok(!/[^\r]\n/.test(cmd)); assert.match(cmd, /claude-workspace\.mjs" --reconnect %\*/);
      for (const { name, body } of files) assert.ok(!/PRIVATE KEY-----|sk-ant-|cw_session=[^`;'"]{20}/.test(body.toString('latin1')), name);
    });

    await step('等待 SSH 登录期间：页面能打开；接口返回 503 和说明，不会挂住', async () => {
      mode('wait'); app1 = client(); await until(() => listening(localPort), 'local server');
      assert.equal((await raw({ path: '/' })).status, 200); const api = await call('GET', '/api/auth'); assert.equal(api.status, 503); assert.equal(api.body.code, 'tunnel_down');
      assert.equal((await ws('events=1')).refused, 503); assert.ok(!app1.text.includes('已连接')); assert.equal(await app1.stop(), 0); mode('ok');
    });

    await step('启动：只监听 127.0.0.1；ssh 参数里只有地址、用户名和端口', async () => {
      app1 = client(); await app1.ready();
      if (fs.existsSync('/proc/net/tcp')) {
        const hex = number => number.toString(16).toUpperCase().padStart(4, '0'); const listeners = ['tcp', 'tcp6'].flatMap(name => fs.existsSync('/proc/net/' + name) ? fs.readFileSync('/proc/net/' + name, 'utf8').split('\n') : []).map(line => line.trim().split(/\s+/)).filter(line => line[3] === '0A').map(line => line[1]);
        assert.deepEqual(listeners.filter(item => [hex(localPort), hex(tunnelPort)].includes(item.split(':')[1])).sort(), [`0100007F:${hex(localPort)}`, `0100007F:${hex(tunnelPort)}`].sort());
      }
      const used = JSON.parse(fs.readFileSync(sshLog, 'utf8').trim().split('\n').at(-1));
      assert.deepEqual(used, sshArguments({ host: 'server.test', user: 'me', sshPort: 0, tunnelPort, remotePort: serverPort })); assert.ok(used.includes(`127.0.0.1:${tunnelPort}:127.0.0.1:${serverPort}`));
    });

    await step('界面来自本机：内容和安全头正确；别的路径、方法、Host 都被拒绝', async () => {
      for (const { name, body } of files.filter(file => file.name.startsWith('claude-workspace/public/'))) {
        const reply = await fetch(origin + name.slice('claude-workspace/public'.length)); assert.equal(reply.status, 200, name); assert.ok(Buffer.from(await reply.arrayBuffer()).equals(body), name);
      }
      const page = await fetch(origin + '/'); assert.match(page.headers.get('content-type'), /^text\/html/); assert.match(page.headers.get('content-security-policy'), /default-src 'self'/); assert.equal(page.headers.get('x-frame-options'), 'DENY'); assert.equal((await fetch(origin + '/', { method: 'HEAD' })).headers.get('content-length'), page.headers.get('content-length'));
      for (const url of ['/../claude-workspace.mjs', '/..%2fclaude-workspace.mjs', '/%2e%2e/config.json', '/..\\tunnel.mjs', '/public/app.js', '/nothing', '/apix']) assert.equal((await raw({ path: url })).status, 404, url);
      for (const url of ['//evil.test/', 'http://evil.test/']) assert.equal((await raw({ path: url })).status, 400, url);
      assert.equal((await raw({ path: '/', method: 'POST' })).status, 405);
      for (const host of ['evil.test', `evil.test:${localPort}`, `127.0.0.1:${localPort + 1}`, '127.0.0.1']) { assert.equal((await raw({ path: '/', headers: { host } })).status, 403, host); assert.equal((await raw({ path: '/api/auth', headers: { host } })).status, 403, host); }
      assert.equal((await raw({ path: '/', headers: { host: `localhost:${localPort}` } })).status, 200);
    });

    await step('登录、接口、对话记录、终端、20 MB 上传和下载：经过仓库自带的 gateway', async () => {
      assert.equal((await call('GET', '/health')).body.ok, true); assert.equal((await call('GET', '/api/info')).status, 401); await wholePath(stack, 'owner');
    });

    await step('来源检查没有放宽：本机先拒绝，服务器自己也拒绝', async () => {
      for (const headers of [{ Origin: 'http://evil.test' }, { Origin: `http://127.0.0.1:${localPort + 1}` }, { Origin: 'null' }]) {
        assert.equal((await call('POST', '/api/folders', { path: 'x' }, headers)).body.code, 'origin_refused'); assert.equal((await ws('events=1', headers)).refused, 403);
      }
      const direct = await raw({ port: tunnelPort, path: '/api/folders', method: 'POST', headers: { host: `127.0.0.1:${localPort}`, origin: 'http://evil.test', cookie, 'x-workspace-request': '1' } }, '{}'); assert.equal(direct.status, 403);
      assert.equal((await raw({ path: '/api/folders', method: 'POST', headers: { origin, cookie } }, '{}')).status, 403);   // without the page's own header: refused by the server
      const kept = cookie; cookie = ''; assert.equal((await ws('events=1')).refused, 401); cookie = kept; assert.ok(!fs.existsSync(path.join(stack.workspace, 'x')));
    });

    await step('取消：下载和上传中途放弃，服务器那边的连接也断开，不留下半个文件；大文件的 409、413 能传回来', async () => {
      fs.closeSync(fs.openSync(path.join(stack.workspace, 'big.bin'), 'w')); fs.truncateSync(path.join(stack.workspace, 'big.bin'), 2 * 1024 ** 3);
      await sleep(200); const before = () => [...relayed].filter(socket => socket.bytesWritten > 10 * 1024 ** 2 || socket.bytesRead > 1024 ** 2).length; await until(() => before() === 0, 'quiet');
      const response = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: localPort, path: '/api/file?download=1&path=big.bin', agent: false, headers: { cookie } }, resolve).on('error', reject));
      let size = 0; response.on('data', chunk => { size += chunk.length; }); response.on('error', () => {}); await until(() => size > 30 * 1024 ** 2, 'download runs'); assert.equal(before(), 1);
      response.destroy(); await until(() => before() === 0, 'download cancelled at the server');
      const upload = http.request({ host: '127.0.0.1', port: localPort, path: '/api/file?path=half.bin', method: 'PUT', agent: false, headers: { cookie, origin, 'x-workspace-request': '1', 'content-length': 40 * 1024 ** 2 } });
      upload.on('error', () => {}); upload.write(Buffer.alloc(8 * 1024 ** 2)); await until(() => before() === 1, 'upload runs'); upload.destroy(); await until(() => before() === 0, 'upload cancelled at the server');
      fs.writeFileSync(path.join(stack.workspace, 'there.bin'), 'old');
      for (let i = 0; i < Number(process.env.CW_REPEAT || 5); i++) { const exists = await raw({ path: '/api/file?path=there.bin', method: 'PUT', headers: { cookie, origin, 'x-workspace-request': '1' } }, Buffer.alloc(40 * 1024 ** 2)); assert.equal(exists.status, 409); assert.match(exists.text, /已存在/); }
      assert.equal(fs.readFileSync(path.join(stack.workspace, 'there.bin'), 'utf8'), 'old');
      const large = await raw({ path: '/api/file?path=large.bin', method: 'PUT', headers: { cookie, origin, 'x-workspace-request': '1' } }, Buffer.alloc(51 * 1024 ** 2)); assert.equal(large.status, 413); assert.match(large.text, /过大/);
      for (const name of ['half.bin', 'large.bin']) assert.ok(!fs.existsSync(path.join(stack.workspace, name)), name);
    });

    await step('SSH 断开：页面还在，接口提示断开；自动重连后不用重新登录，对话只补缺的部分', async () => {
      const conversation = (await call('POST', '/api/sessions', { kind: 'chat', name: 'c', directory: '' })).body; const first = await ws(`chat=${conversation.id}`); await until(() => first.frames.some(frame => frame.type === 'synced'), 'synced');
      const hello = first.frames.find(frame => frame.type === 'hello'); assert.ok(hello.epoch);
      first.send(JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), text: 'hello', attachments: [] })); await until(() => first.frames.some(frame => JSON.stringify(frame).includes('"result"')), 'answer');
      const cursor = Math.max(...first.frames.map(frame => frame.seq ?? frame.cursor ?? 0)); assert.ok(cursor > 0);
      mode('refused'); const old = sshPid(); process.kill(old, 'SIGKILL'); assert.equal((await first.gone).code, 1006);
      await until(() => app1.text.includes('拒绝了 SSH 连接'), 'retry message'); assert.equal((await fetch(origin + '/')).status, 200); assert.equal((await call('GET', '/api/sessions')).body.code, 'tunnel_down');
      mode('ok'); await until(() => app1.text.includes('已重新连接'), 'reconnected', 20000); assert.notEqual(sshPid(), old);
      assert.ok((await call('GET', '/api/sessions')).body.some(item => item.id === conversation.id));
      const again = await ws(`chat=${conversation.id}&epoch=${hello.epoch}&after=${cursor}`); await until(() => again.frames.some(frame => frame.type === 'synced'), 'synced again');
      assert.equal(again.frames.find(frame => frame.type === 'hello').resume, true); assert.ok(!again.frames.some(frame => frame.type === 'history')); again.close(); await again.gone;
    });

    await step('线上用的多账号入口（deploy/production）：两个账号都能登录和使用，各看各的', async () => {
      const source = path.join(repo, 'deploy/production/account-gateway.base.mjs'); assert.ok(fs.existsSync(source), 'account gateway is missing');
      const folder = path.join(base, 'accounts'); fs.mkdirSync(folder); fs.copyFileSync(source, path.join(folder, 'gateway.mjs')); fs.symlinkSync(path.join(repo, 'public'), path.join(folder, 'public'));
      const socketPath = path.join(folder, 'run', 'http.sock');
      children.push(spawn(process.execPath, [path.join(folder, 'gateway.mjs')], { stdio: 'ignore', env: { PATH: process.env.PATH, WEB_SOCKET: socketPath, GATEWAY_STATE_DIR: path.join(folder, 'state'), WEB_ACCOUNTS_JSON: JSON.stringify({ owner: sock(stack), friend: sock(stack2) }) } }));
      await until(() => fs.existsSync(socketPath), 'account gateway'); const kept = target; target = { path: socketPath }; for (const socket of relayed) socket.destroy();
      try {
        await wholePath(stack2, 'friend'); assert.match(cookie, /cw_account=/); const theirs = (await call('GET', '/api/files?path=')).text; assert.ok(!theirs.includes('big.bin'));
        await wholePath(stack, 'owner'); assert.ok((await call('GET', '/api/files?path=')).text.includes('big.bin'));
      } finally { target = kept; for (const socket of relayed) socket.destroy(); }
    });

    if (process.env.CW_PLAYWRIGHT) await step('真实浏览器：打开、登录、用终端、断线后自己恢复；没有 CSP 报错', async () => {
      const { chromium } = require(process.env.CW_PLAYWRIGHT); const browser = await chromium.launch({ executablePath: process.env.CW_CHROME || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
      try {
        const page = await (await browser.newContext({ viewport: { width: 1360, height: 850 } })).newPage(); const problems = []; const foreign = [];
        page.on('console', message => { if (/Content Security Policy|Refused to/i.test(message.text())) problems.push(message.text()); }); page.on('pageerror', error => problems.push(String(error)));
        page.on('request', request => { if (!request.url().startsWith(origin + '/') && !/^(data|blob):/.test(request.url())) foreign.push(request.url()); });
        await page.goto(origin + '/'); await page.fill('#account-name', 'owner'); await page.fill('#access-key', stack.key); await page.click('#login-submit');
        await until(() => page.evaluate(() => state.authenticated && state.events?.readyState === 1), 'page', 15000);
        await page.evaluate(() => createSession('shell', '终端测试', '')); await until(() => page.evaluate(() => state.socket?.readyState === 1), 'page', 15000);
        await page.evaluate(() => send('echo browser-$((40+2))\r')); await until(() => page.evaluate(() => { const buffer = terminal.buffer.active; for (let i = 0; i < buffer.length; i++) if (buffer.getLine(i)?.translateToString().includes('browser-42')) return true; return false; }), 'page', 15000);
        if (process.env.CW_SHOTS) { fs.mkdirSync(process.env.CW_SHOTS, { recursive: true }); await page.screenshot({ path: path.join(process.env.CW_SHOTS, 'terminal.png') }); }
        process.kill(sshPid(), 'SIGKILL'); await until(() => page.evaluate(() => state.events?.readyState !== 1), 'page notices'); await until(() => page.evaluate(() => state.authenticated && state.events?.readyState === 1), 'page recovers', 25000);
        assert.deepEqual(problems, []); assert.deepEqual(foreign, []);
      } finally { await browser.close(); }
    });

    await step('服务器从来没有收到界面文件的请求；窗口输出里没有访问密钥和 Cookie', async () => {
      assert.ok(seen.length > 20); assert.deepEqual([...new Set(seen.filter(line => !/^[A-Z]+ \/(api\/|health$|ws\?)/.test(line)))], []);
      for (const secret of [stack.key, stack2.key, ...cookie.split('; ').map(item => item.slice(item.indexOf('=') + 1))]) { assert.ok(secret.length > 10); assert.ok(!app1.text.includes(secret)); assert.ok(!fs.readFileSync(sshLog, 'utf8').includes(secret)); }
      assert.ok(!fs.existsSync(path.join(app, 'config.json')));
    });

    await step('关闭：Ctrl+C、结束进程、关窗口都会停掉 ssh，两个端口都释放', async () => {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        if (app1.exitCode !== null) { app1 = client(); await app1.ready(); }
        const socket = signal === 'SIGINT' ? await ws('events=1') : null; const pid = sshPid(); assert.ok(running(pid)); const started = Date.now();
        assert.equal(await app1.stop(signal), 0, signal); assert.ok(Date.now() - started < 3000); if (socket) await socket.gone; await until(() => !running(pid), 'ssh ended'); assert.ok(!await listening(localPort)); assert.ok(!await listening(tunnelPort));
      }
    });

    await step('不加 --reconnect：断线后说明原因并退出', async () => {
      const once = client(['--host', 'me@server.test']); await once.ready(); process.kill(sshPid(), 'SIGKILL'); assert.equal(await once.done, 1); assert.match(once.text, /SSH 连接断开了/); assert.ok(!await listening(localPort));
    });

    await step('错误说明：端口占用、登录失败、主机密钥、地址不对、选项不对；登录失败不会反复重试', async () => {
      const ends = async (pattern, ...args) => { const child = client(...args); assert.equal(await child.done, 1, child.text); assert.match(child.text, pattern); assert.ok(!/\n\s+at /.test(child.text), child.text); };
      for (const [number, option] of [[localPort, 'local-port'], [tunnelPort, 'tunnel-port']]) { const busy = net.createServer().listen(number, '127.0.0.1'); await sleep(50); await ends(new RegExp(`${number} 已被占用[^]*--${option}`)); await new Promise(resolve => busy.close(resolve)); }
      const count = () => fs.readFileSync(sshLog, 'utf8').trim().split('\n').length;
      for (const [value, pattern] of [['denied', /SSH 登录失败/], ['hostkey', /主机密钥没有通过验证/], ['refused', /拒绝了 SSH 连接/]]) { mode(value); const before = count(); await ends(pattern); assert.equal(count(), before + 1); } mode('ok');
      const before = count();
      for (const host of ['-oProxyCommand=touch pwned', 'a b', 'a;b', '$(x)']) await ends(/服务器地址的格式不对/, [`--host=${host}`]);
      await ends(/用户名的格式不对/, ['--host', 'a', '--user=-oX']); await ends(/没有服务器地址/, []); await ends(/选项不对/, ['--host', 'a', '--password', 'x']); await ends(/不能相同/, ['--host', 'a', '--local-port', '2000', '--tunnel-port', '2000'], { bare: true }); await ends(/1024～65535/, ['--host', 'a', '--local-port', '80'], { bare: true });
      assert.equal(count(), before);
    });

    await step('工作区还没启动：说明原因并等待，启动后自动接上', async () => {
      await closeServer(); const waiting = client(); await until(() => /端口没有响应/.test(waiting.text), 'explained'); assert.ok(!waiting.text.includes('open failed')); await openServer(); await waiting.ready(); assert.equal(await waiting.stop(), 0);
    });

    await step('首次填写：地址和用户名存进 config.json，以后直接使用；里面写密码会被拒绝', async () => {
      const file = path.join(app, 'config.json'); const run = input => spawnSync(process.execPath, [path.join(app, 'claude-workspace.mjs'), '--setup'], { input, encoding: 'utf8' });
      assert.equal(run('\n').status, 1); assert.ok(!fs.existsSync(file));
      const child = spawn(process.execPath, [path.join(app, 'claude-workspace.mjs'), '--setup'], { stdio: ['pipe', 'pipe', 'inherit'] }); children.push(child); let text = ''; child.stdout.on('data', chunk => { text += chunk; }); const code = new Promise(resolve => child.on('close', resolve));
      await until(() => text.includes('服务器地址：'), 'first question'); child.stdin.write('server.test\n'); await until(() => text.includes('用户名：'), 'second question'); child.stdin.write('me\n'); assert.equal(await code, 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { host: 'server.test', user: 'me' });
      const saved = client([]); await saved.ready(); assert.match(saved.text, /me@server\.test/); assert.equal(await saved.stop(), 0);
      fs.writeFileSync(file, '{"host":"a","password":"x"}'); const refused = client([]); assert.equal(await refused.done, 1); assert.match(refused.text, /不认识的项目“password”/); fs.rmSync(file);
    });

    await step('大数据量：浏览器读得慢时，下载和终端流都停在服务器那边，不堆在客户端内存里', async () => {
      // An endless server; how much it can get rid of while the browser does not read is all that is buffered on the way.
      let sent = 0; const block = Buffer.alloc(65536, 120); const pour = socket => { const more = () => { while (!socket.destroyed) { sent += block.length; if (!socket.write(block)) break; } }; socket.on('drain', more); socket.on('error', () => {}); more(); };
      const endless = http.createServer((_req, res) => { res.writeHead(200); pour(res); }); endless.on('upgrade', (_req, socket) => { socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); pour(socket); });
      await new Promise(resolve => endless.listen(tunnelPort, '127.0.0.1', resolve)); const local = createLocalServer({ files: new Map(), port: localPort, tunnelPort, isUp: () => true }); await local.listen();
      try { for (const upgrade of [false, true]) {
        sent = 0; const socket = net.connect(localPort, '127.0.0.1'); socket.on('error', () => {}); socket.write(`GET ${upgrade ? '/ws?x' : '/api/x'} HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\n${upgrade ? `Origin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` : ''}\r\n`);
        await until(() => sent > 0, 'flow'); await sleep(700); const plateau = sent; await sleep(500); assert.equal(sent, plateau, 'still flowing'); assert.ok(plateau < 40 * 1024 ** 2, `${plateau} bytes buffered`);
        let got = 0; socket.on('data', chunk => { got += chunk.length; }); await until(() => got > plateau + 50 * 1024 ** 2, 'flows again'); socket.destroy();
      } } finally { local.close(); endless.closeAllConnections(); await new Promise(resolve => endless.close(resolve)); }
    });

    await step('边缘情况：空闲连接被关时 GET 重发一次，POST 绝不重发；上传中途的 413 能传到浏览器', async () => {
      const count = { GET: 0, POST: 0 }; const sockets = new Set();
      const odd = http.createServer((req, res) => {
        if (req.url === '/api/early') { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('{"error":"too large"}'); return; }
        if (req.url === '/api/ok') return req.resume().on('end', () => res.end('{}'));
        count[req.method]++; if (req.method === 'POST' || req.socket.used) return req.socket.resetAndDestroy(); req.socket.used = true; res.end('{}');
      }); odd.on('connection', socket => sockets.add(socket));
      await new Promise(resolve => odd.listen(tunnelPort, '127.0.0.1', resolve)); const local = createLocalServer({ files: new Map(), port: localPort, tunnelPort, isUp: () => true }); await local.listen();
      try {
      for (let i = 0; i < 3; i++) assert.equal((await raw({ path: '/api/a' })).status, 200); assert.equal(count.GET, 5); assert.equal(sockets.size, 3);
      assert.equal((await raw({ path: '/api/a', method: 'POST', headers: { origin } }, '{}')).status, 502); assert.equal(count.POST, 1);
      const used = sockets.size; for (let i = 0; i < 3; i++) assert.equal((await raw({ path: '/api/ok', method: 'POST', headers: { origin } }, '{}')).status, 200); assert.equal(sockets.size, used + 3, 'a POST used an old connection');
      const early = await raw({ path: '/api/early', method: 'PUT', headers: { origin } }, Buffer.alloc(30 * 1024 ** 2)); assert.equal(early.status, 413); assert.match(early.text, /too large/);
      } finally { local.close(); odd.closeAllConnections(); await new Promise(resolve => odd.close(resolve)); }
    });

    if (process.env.CW_SSH && process.env.CW_SSHD) await step('真正的 OpenSSH：登录、终端、上传下载、断线重连、错误的密钥、换掉的主机密钥；在终端里首次填写、核对指纹、输入口令', async () => {
      const dir = path.join(base, 'ssh'); fs.mkdirSync(dir, { mode: 0o700 }); const sshPort = port + 8; const at = name => path.join(dir, name);
      const pem = name => { const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 }); fs.writeFileSync(at(name), privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 });
        const { n, e } = publicKey.export({ format: 'jwk' }); const field = data => { const size = Buffer.alloc(4); size.writeUInt32BE(data.length); return Buffer.concat([size, data]); }; const positive = text => { const data = Buffer.from(text, 'base64url'); return data[0] & 0x80 ? Buffer.concat([Buffer.alloc(1), data]) : data; };
        return 'ssh-rsa ' + Buffer.concat([field(Buffer.from('ssh-rsa')), field(positive(e)), field(positive(n))]).toString('base64'); };
      const host = pem('host'); const host2 = pem('host2'); fs.writeFileSync(at('authorized'), pem('user') + '\n', { mode: 0o600 }); pem('stranger');
      const known = key => fs.writeFileSync(at('known'), `[127.0.0.1]:${sshPort} ${key}\n`); known(host);
      const ssh = key => { fs.writeFileSync(at('config'), `Host server.test\n  HostName 127.0.0.1\n  Port ${sshPort}\n  IdentityFile ${at(key)}\n  IdentitiesOnly yes\n  UserKnownHostsFile ${at('known')}\n  GlobalKnownHostsFile /dev/null\n  StrictHostKeyChecking yes\n  PasswordAuthentication no\n`); useSsh(`'${process.env.CW_SSH}' -F '${at('config')}'`); };
      let daemon; const start = async () => { daemon = spawn(process.env.CW_SSHD, ['-D', '-e', '-f', '/dev/null', '-h', at('host'), '-p', String(sshPort), '-o', 'ListenAddress=127.0.0.1', '-o', `AuthorizedKeysFile=${at('authorized')}`, '-o', 'UsePAM=no', '-o', 'StrictModes=no', '-o', 'PidFile=none', '-o', 'PasswordAuthentication=no'], { stdio: ['ignore', 'ignore', 'pipe'] }); daemon.log = ''; daemon.stderr.on('data', chunk => { daemon.log += chunk; }); children.push(daemon); await until(() => listening(sshPort), 'sshd'); };
      await start(); ssh('user'); const args = ['--host', 'server.test', '--user', os.userInfo().username, '--reconnect'];
      const real = client(args); await real.ready(); await wholePath(stack, 'owner'); const socket = await ws('events=1');
      daemon.kill(); process.kill(sshPid(), 'SIGTERM'); assert.equal((await socket.gone).code, 1006); await until(() => /拒绝了 SSH 连接/.test(real.text), 'refused'); await start(); await until(() => real.text.includes('已重新连接'), 'reconnected', 25000);
      assert.equal((await call('GET', '/api/auth')).body.authenticated, true);
      const pid = sshPid(); assert.equal(await real.stop(), 0); assert.ok(!running(pid));
      ssh('stranger'); const stranger = client(args); assert.equal(await stranger.done, 1); assert.match(stranger.text, /SSH 登录失败/);
      ssh('user'); known(host2); const changed = client(args); assert.equal(await changed.done, 1); assert.match(changed.text, /主机密钥没有通过验证/);
      known(host); await closeServer(); const waiting = client(args); await until(() => /端口没有响应/.test(waiting.text), 'explained'); await openServer(); await waiting.ready(); assert.ok(!waiting.text.includes('open failed')); assert.equal(await waiting.stop(), 0);

      // As a person does it: the start script in a terminal, address and user name, the fingerprint, the passphrase.
      const pty = require(path.join(process.env.CW_NODE_MODULES || path.join(repo, 'node_modules'), 'node-pty'));
      const locked = crypto.createPrivateKey(fs.readFileSync(at('user'))).export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'Pass-phrase-9x' }); fs.writeFileSync(at('locked'), locked, { mode: 0o600 });
      ssh('locked'); fs.rmSync(at('known')); fs.writeFileSync(at('config'), fs.readFileSync(at('config'), 'utf8').replace('StrictHostKeyChecking yes', 'StrictHostKeyChecking ask'));
      for (const leave of ['ctrl-c', 'window']) {
        const window = pty.spawn(path.join(app, 'start-macos.command'), ['--no-open', '--local-port', String(localPort), '--tunnel-port', String(tunnelPort), '--remote-port', String(serverPort)], { cwd: base, cols: 200, rows: 40, env: { PATH: `${bin}:${process.env.PATH}`, HOME: base, LANG: 'C.UTF-8' } });
        let screen = ''; window.onData(data => { screen += data; }); const code = new Promise(resolve => window.onExit(event => resolve(event.exitCode))); const shows = text => until(() => screen.includes(text), `${text} in: ${screen}`);
        if (leave === 'ctrl-c') { await shows('服务器地址：'); window.write('server.test\r'); await shows('用户名：'); window.write(os.userInfo().username + '\r'); await shows('(yes/no'); window.write('yes\r'); }
        await shows('passphrase for'); window.write('Pass-phrase-9x\r'); await shows('已连接'); assert.ok(!screen.includes('Pass-phrase')); assert.equal((await call('GET', '/api/auth')).status, 200);
        const last = sshPid(); if (leave === 'ctrl-c') { window.write('\x03'); assert.equal(await code, 0); } else { window.kill('SIGHUP'); await code; }
        await until(async () => !running(last) && !await listening(localPort) && !await listening(tunnelPort), 'everything ended');
      }
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(app, 'config.json'), 'utf8'))), ['host', 'user']);
      daemon.kill();
    });
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    relay.close(); for (const socket of relayed) socket.destroy(); await Promise.all([stack.stop(), stack2.stop()]);
    for (const item of [base, stack.base, stack2.base]) fs.rmSync(item, { recursive: true, force: true });
  }
  const failed = results.filter(item => !item.pass).length; console.log(`\n${results.length - failed}/${results.length} passed`); if (out) fs.writeFileSync(out, JSON.stringify(results, null, 1)); process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
