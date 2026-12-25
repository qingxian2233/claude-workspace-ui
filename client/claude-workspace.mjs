#!/usr/bin/env node
// Claude Workspace client: the page comes from this folder, the work stays on the server.
// browser → 127.0.0.1:18360 (this program) → 127.0.0.1:18361 (ssh) → server 127.0.0.1:18160
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import util from 'node:util';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLocalServer, loadPublic } from './local-server.mjs';
import { openTunnel } from './tunnel.mjs';

const self = fileURLToPath(import.meta.url);
const folder = path.dirname(self);
const configFile = path.join(folder, 'config.json');
const HELP = `用法：node claude-workspace.mjs [选项]

  --host <地址>         服务器地址，或 ~/.ssh/config 里的名称；也可以写成 用户@地址
  --user <用户名>       SSH 用户名（不填时由 ssh 自己决定）
  --ssh-port <端口>     SSH 端口（不填时由 ssh 自己决定，一般是 22）
  --local-port <端口>   网页在本机的端口，默认 18360
  --tunnel-port <端口>  SSH 隧道在本机的端口，默认 18361
  --remote-port <端口>  工作区在服务器上的端口，默认 18160
  --reconnect           SSH 断开后自动重连
  --no-open             不自动打开浏览器
  --setup               重新填写服务器地址和用户名，保存到 config.json
  --help                显示这段说明

选项也可以写进 config.json，例如 {"host": "server.example", "user": "me"}；命令行优先。
密码和密钥由 ssh 自己处理，不要写进这里。`;
const OPTIONS = { host: 'string', user: 'string', 'ssh-port': 'string', 'local-port': 'string', 'tunnel-port': 'string', 'remote-port': 'string',
  reconnect: 'boolean', 'no-open': 'boolean', setup: 'boolean', help: 'boolean' };
class Problem extends Error {}
const say = text => console.log(text);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readConfig() {
  let text;
  try { text = fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw new Problem(`读不了 config.json（${error.code}）。`); }
  let data;
  try { data = JSON.parse(text); } catch { throw new Problem('config.json 的格式不对，请修改，或删掉它再运行。'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Problem('config.json 的格式不对，请修改，或删掉它再运行。');
  for (const name of Object.keys(data)) if (!Object.hasOwn(OPTIONS, name) || ['setup', 'help'].includes(name)) throw new Problem(`config.json 里有不认识的项目“${name}”。密码和密钥不要写在这里。`);
  return data;
}
function readArguments() {
  try { return util.parseArgs({ options: Object.fromEntries(Object.entries(OPTIONS).map(([name, type]) => [name, { type }])) }).values; }
  catch (error) { throw new Problem(`命令行选项不对：${error.message}\n用 --help 查看全部选项。`); }
}
// These become arguments of ssh: nothing that starts like an option, no spaces or shell characters.
function address(values) {
  let host = String(values.host ?? '').trim(); let user = String(values.user ?? '').trim();
  const both = /^([^@]+)@([^@]+)$/.exec(host);
  if (both) { host = both[2]; user ||= both[1]; }
  if (host && !/^[A-Za-z0-9:][A-Za-z0-9._:%-]*$/.test(host)) throw new Problem('服务器地址的格式不对。');
  if (user && !/^[A-Za-z0-9_][A-Za-z0-9._\\-]*$/.test(user)) throw new Problem('SSH 用户名的格式不对。');
  return { host, user };
}
function portNumber(values, name, fallback, lowest = 1024) {
  if (values[name] === undefined) return fallback;
  const port = Number(values[name]);
  if (!Number.isInteger(port) || port < lowest || port > 65535) throw new Problem(`--${name} 要填 ${lowest}～65535 之间的数字。`);
  return port;
}

// Runs as its own process, so that nothing here still reads the keyboard when ssh asks for a password.
async function setup() {
  const config = readConfig();
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  input.on('SIGINT', () => process.exit(130)); input.on('close', () => process.exit(1));
  const ask = question => new Promise(resolve => input.question(question, resolve));
  say('填写你的服务器（只保存地址和用户名，密码不会保存）。');
  for (;;) {
    const host = (await ask(`服务器地址${config.host ? `［${config.host}］` : ''}：`)).trim() || config.host;
    const user = (await ask(`SSH 用户名${config.user ? `［${config.user}］` : ''}：`)).trim() || config.user;
    try {
      const entered = address({ host, user });
      if (!entered.host) throw new Problem('服务器地址不能为空。');
      if (!entered.user) delete entered.user;
      fs.writeFileSync(configFile, JSON.stringify({ ...config, ...entered }, null, 2) + '\n');
      say('已保存到 config.json。'); process.exit(0);
    } catch (error) { if (!(error instanceof Problem)) throw new Problem(`保存不了 config.json（${error.code}）。请把整个文件夹放到能写入的位置。`); say(error.message); }
  }
}

function portProblem(error, port, option) {
  if (error.code === 'EADDRINUSE') return new Problem(`本机端口 ${port} 已被占用，可能已经开着一个客户端，或上次的 ssh 还没退出。\n请先关掉它，或加上 --${option} 换一个端口。`);
  if (error.code === 'EACCES') return new Problem(`系统不允许使用本机端口 ${port}。请加上 --${option} 换一个端口。`);
  return error;
}
// Before ssh starts: otherwise an unrelated program on this port could be taken for the tunnel.
const checkFree = port => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject); server.listen(port, '127.0.0.1', () => server.close(resolve));
});
function openBrowser(url) {
  const [command, ...rest] = process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : [process.platform === 'darwin' ? 'open' : 'xdg-open', url];
  const child = spawn(command, rest, { stdio: 'ignore', detached: true });
  child.on('error', () => say(`没能自动打开浏览器，请手动打开 ${url}`)); child.unref();
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 18 || (major === 18 && minor < 3)) throw new Problem(`Node.js 版本太旧（${process.versions.node}），需要 18.3 或更新。请到 https://nodejs.org/ 安装 LTS 版本。`);
  const given = readArguments();
  if (given.help) return say(HELP);
  if (given.setup) return setup();
  let values = { ...readConfig(), ...given };
  if (!address(values).host) {
    if (!process.stdin.isTTY) throw new Problem('没有服务器地址。请加上 --host，或运行 --setup 填写。');
    if (spawnSync(process.execPath, [self, '--setup'], { stdio: 'inherit' }).status !== 0) throw new Problem('没有填写服务器地址，已退出。');
    values = { ...readConfig(), ...given };
  }
  const options = { ...address(values), sshPort: portNumber(values, 'ssh-port', 0, 1), localPort: portNumber(values, 'local-port', 18360),
    tunnelPort: portNumber(values, 'tunnel-port', 18361), remotePort: portNumber(values, 'remote-port', 18160, 1) };
  if (options.localPort === options.tunnelPort) throw new Problem('--local-port 和 --tunnel-port 不能相同。');
  const url = `http://127.0.0.1:${options.localPort}/`;

  // In the package the page lies next to this file; in the repository one level up.
  const publicDir = [path.join(folder, 'public'), path.join(folder, '..', 'public')].find(directory => fs.existsSync(path.join(directory, 'index.html')));
  if (!publicDir) throw new Problem('找不到 public 文件夹。请重新解压完整的压缩包。');
  let up = false; let tunnel; let stopping = false;
  const local = createLocalServer({ files: await loadPublic(publicDir), port: options.localPort, tunnelPort: options.tunnelPort, isUp: () => up });
  await local.listen().catch(error => { throw portProblem(error, options.localPort, 'local-port'); });
  await checkFree(options.tunnelPort).catch(error => { throw portProblem(error, options.tunnelPort, 'tunnel-port'); });

  async function stop(code) {
    if (stopping) return;
    stopping = true; up = false; local.close();
    if (tunnel) {
      tunnel.kill('SIGTERM');
      if (await Promise.race([tunnel.closed, sleep(2000).then(() => 'late')]) === 'late') tunnel.kill('SIGKILL');
    }
    process.exit(code);
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { if (!stopping) say('\n正在关闭…'); stop(0); });
  process.on('exit', () => tunnel?.kill('SIGKILL'));

  say(`正在连接 ${options.user ? options.user + '@' : ''}${options.host} …（需要密码时请在这个窗口输入）`);
  let opened = false; let failures = 0;
  while (!stopping) {
    tunnel = openTunnel(options, { onWaiting: answer => say(answer === 'other'
      ? `SSH 已连上，但服务器的 ${options.remotePort} 端口不是 Claude 工作区。请检查 --remote-port。`
      : `SSH 已连上，但服务器的 ${options.remotePort} 端口没有响应。工作区可能没有启动，正在等待…`) });
    up = await tunnel.ready;
    if (up && !stopping) {
      say(opened ? '已重新连接。' : `已连接。网页：${url}\n使用期间不要关闭这个窗口；按 Ctrl+C 退出。`);
      if (!opened && !values['no-open']) openBrowser(url);
      opened = true; failures = 0;
    }
    const reason = await tunnel.closed;
    up = false; local.dropIdle();
    await sleep(200);   // Ctrl+C also reaches ssh itself, sometimes first
    if (stopping) return;
    // Before the first success the cause is most likely a wrong setting: say so instead of trying forever.
    if (reason.permanent || !opened || !values.reconnect) { console.error(reason.message); return stop(1); }
    const delay = Math.min(30, 2 ** failures++);
    say(`${reason.message}\n${delay} 秒后重新连接…`);
    await sleep(delay * 1000);
  }
}
main().catch(error => { console.error(error instanceof Problem ? error.message : error); process.exit(1); });
