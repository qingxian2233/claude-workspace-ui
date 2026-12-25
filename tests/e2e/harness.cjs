// Starts the REAL backend (backend/server.mjs + chat-bridge.mjs) in an isolated temp directory with the
// scripted fake CLI, plus a TCP relay that the tests can cut to simulate network loss.
// Nothing here touches the local Claude configuration or an existing tmux server.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');

const repo = path.resolve(__dirname, '..', '..');
const FAKE = path.join(repo, 'tests', 'fixtures', 'fake-claude.mjs');
try { fs.chmodSync(FAKE, 0o755); } catch { /* read-only checkout: must already be executable */ }

// These tests start real terminals. Without tmux only the terminal hand-over fails, with a misleading HTTP 500.
function requireTmux() {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); }
  catch { throw new Error('tmux is required for these tests: `brew install tmux` / `apt-get install tmux`, or run `npm run test:linux` (Docker).'); }
}
async function startStack({ port, env = {}, claudePath = FAKE, label = 'e2e' } = {}) {
  requireTmux();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `cw-${label}-`));
  const dirs = Object.fromEntries(['app', 'workspace', 'home', 'state', 'run'].map(name => [name, path.join(base, name)]));
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const appBackend = path.join(dirs.app, 'backend'); fs.mkdirSync(appBackend);
  for (const file of ['server.mjs', 'chat-bridge.mjs', 'chat-history.mjs', 'claude-service.mjs', 'file-ops.mjs', 'exchange-marks.mjs', 'held-files.mjs']) fs.copyFileSync(path.join(repo, 'backend', file), path.join(appBackend, file));
  fs.mkdirSync(path.join(dirs.app, 'nas-sync'));   // as the Dockerfile does
  for (const file of ['exchange.mjs', 'errors.mjs']) fs.copyFileSync(path.join(repo, 'nas-sync', file), path.join(dirs.app, 'nas-sync', file));
  const tmuxConf = path.join(repo, 'deploy', 'tmux.conf');
  fs.copyFileSync(tmuxConf, path.join(appBackend, 'tmux.conf'));
  fs.symlinkSync(path.join(repo, 'public'), path.join(dirs.app, 'public'));
  const nodeModules = process.env.CW_NODE_MODULES || path.join(repo, 'node_modules');
  fs.symlinkSync(nodeModules, path.join(dirs.app, 'node_modules'));
  // A small research-style workspace.
  fs.mkdirSync(path.join(dirs.workspace, 'experiments')); fs.mkdirSync(path.join(dirs.workspace, 'notes'));
  fs.writeFileSync(path.join(dirs.workspace, 'README.md'), '# 示例项目\n\n用于本地端到端测试。\n');
  fs.writeFileSync(path.join(dirs.workspace, 'experiments', 'baseline.py'), 'print("hello")\n');
  const workspace = fs.realpathSync(dirs.workspace);
  const logFile = path.join(base, 'fake.jsonl'); fs.writeFileSync(logFile, '');
  const tmuxSocket = `cw-${label}-${process.pid}`;
  const socketPath = path.join(dirs.run, 'http.sock');
  const server = spawn(process.execPath, [path.join(appBackend, 'server.mjs')], {
    env: { ...process.env, HOME: dirs.home, WORKSPACE_DIR: workspace, WEB_STATE_DIR: dirs.state, WEB_SOCKET: socketPath, WEB_TMUX_SOCKET: tmuxSocket,
      WEB_CLAUDE_PATH: claudePath, WEB_NETWORK: 'proxy', WEB_ACCOUNT_NAME: 'owner', FAKE_LOG: logFile,
      // Never the real Claude config: the developer's shell may export CLAUDE_CONFIG_DIR.
      CLAUDE_CONFIG_DIR: path.join(dirs.home, '.claude'), ...env },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });
  const deadline = Date.now() + 15000;
  while (!/ready on private Unix socket/.test(output)) {
    if (server.exitCode !== null || Date.now() > deadline) throw new Error('server did not start:\n' + output);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  // Relay: browser → TCP → unix socket. drop() cuts every live connection; block(ms) refuses new ones.
  const sockets = new Set(); let blockedUntil = 0;
  const relay = net.createServer(client => {
    if (Date.now() < blockedUntil) { client.destroy(); return; }
    const upstream = net.createConnection(socketPath);
    sockets.add(client); sockets.add(upstream);
    client.pipe(upstream).pipe(client);
    const forget = () => { sockets.delete(client); sockets.delete(upstream); client.destroy(); upstream.destroy(); };
    client.on('error', forget); upstream.on('error', forget); client.on('close', forget); upstream.on('close', forget);
  });
  await new Promise(resolve => relay.listen(port, '127.0.0.1', resolve));
  const key = fs.readFileSync(path.join(dirs.state, 'access-key'), 'utf8').trim();
  const encode = dir => dir.replace(/[^A-Za-z0-9]/g, '-');
  return {
    base, workspace, home: dirs.home, url: `http://127.0.0.1:${port}/`, origin: `http://127.0.0.1:${port}`, key, output: () => output,
    log: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    transcriptDir: (directory = '') => path.join(dirs.home, '.claude', 'projects', encode(path.join(workspace, directory))),
    // A transcript written as Claude Code would, but with no web conversation yet (= "history only").
    seedTranscript(id, title, directory = '') {
      const dir = this.transcriptDir(directory); fs.mkdirSync(dir, { recursive: true });
      const cwd = path.join(workspace, directory);
      const lines = [
        { type: 'user', uuid: require('crypto').randomUUID(), sessionId: id, cwd, isSidechain: false, message: { role: 'user', content: title } },
        { type: 'assistant', uuid: require('crypto').randomUUID(), sessionId: id, cwd, isSidechain: false, message: { id: 'msg_seed_' + id.slice(0, 6), role: 'assistant', model: 'fake', content: [{ type: 'text', text: '（测试替身）这是历史里的回答。' }] } },
      ];
      fs.writeFileSync(path.join(dir, id + '.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
      return path.join(dir, id + '.jsonl');
    },
    drop() { const count = sockets.size; for (const socket of sockets) socket.destroy(); sockets.clear(); return count; },
    block(ms) { blockedUntil = Date.now() + ms; return this.drop(); },
    alive: pid => { try { process.kill(pid, 0); return true; } catch { return false; } },
    async stop() {
      relay.close(); for (const socket of sockets) socket.destroy();
      if (server.exitCode === null) { server.kill('SIGTERM'); const end = Date.now() + 15000; while (server.exitCode === null && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100)); }
      try { execFileSync('tmux', ['-L', tmuxSocket, 'kill-server'], { stdio: 'ignore' }); } catch { /* no tmux server */ }
      return server.exitCode;
    },
  };
}
module.exports = { startStack, FAKE, repo };
