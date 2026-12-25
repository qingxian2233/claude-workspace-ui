// One run of the system's ssh with a single local forward. ssh itself asks for passwords, passphrases and
// unknown host keys in the terminal; this program never sees them.
import http from 'node:http';
import { spawn } from 'node:child_process';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// ssh prints one such line for each connection the server refuses; the client reports that once by itself.
const CHANNEL_NOISE = /^channel \d+: open failed.*\r?\n?/gm;

export function sshArguments({ host, user, sshPort, tunnelPort, remotePort }) {
  return ['-N', '-T', '-a', '-x',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none',   // a shared connection would outlive or replace this process
    '-L', `127.0.0.1:${tunnelPort}:127.0.0.1:${remotePort}`,
    ...(sshPort ? ['-p', String(sshPort)] : []), ...(user ? ['-l', user] : []), host];
}

// Why ssh ended, in words. `permanent`: trying again by itself cannot help, or could lock the account.
export function explain(text, { host, tunnelPort, code }) {
  const cases = [
    [/IDENTIFICATION HAS CHANGED|Host key verification failed/i, true, '服务器的主机密钥没有通过验证。如果服务器没有重装过，可能有人冒充它，请先向管理员核对指纹。'],
    [/Permission denied|Too many authentication failures/i, true, 'SSH 登录失败：用户名、密码或密钥不对。'],
    [/Address already in use|cannot listen to port|Could not request local forwarding/i, true, `本机端口 ${tunnelPort} 被占用。请关掉占用它的程序，或加上 --tunnel-port 换一个端口。`],
    [/Could not resolve hostname/i, false, `找不到服务器 ${host}。请检查地址和网络。`],
    [/Connection refused/i, false, `服务器 ${host} 拒绝了 SSH 连接。请检查地址、SSH 端口和 SSH 服务。`],
    [/timed out|not responding|No route to host|Network is unreachable/i, false, `连接服务器 ${host} 超时，或网络中断。`],
  ];
  for (const [pattern, permanent, message] of cases) if (pattern.test(text)) return { permanent, message };
  return { permanent: false, message: `SSH 连接断开了（退出代码 ${code ?? '无'}）。` };
}

// Is it the workspace that answers at the end of the tunnel? 'closed': nothing listens on this computer yet.
function probe(tunnelPort, localPort) {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port: tunnelPort, path: '/health', agent: false, timeout: 10_000, headers: { host: `127.0.0.1:${localPort}` } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; if (text.length > 4096) request.destroy(); });
      response.on('error', () => resolve('silent'));
      response.on('end', () => { try { resolve(typeof JSON.parse(text).ok === 'boolean' ? 'ready' : 'other'); } catch { resolve('other'); } });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', error => resolve(error.code === 'ECONNREFUSED' ? 'closed' : 'silent'));
  });
}

// ready: true once the workspace answers, false if ssh ends first. closed: why ssh ended.
export function openTunnel(options, { onWaiting = () => {} } = {}) {
  const child = spawn('ssh', sshArguments(options), { stdio: ['inherit', 'inherit', 'pipe'] });
  let tail = ''; let ended = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    const text = chunk.replace(CHANNEL_NOISE, '');
    tail = (tail + text).slice(-4000); process.stderr.write(text);
  });
  const closed = new Promise(resolve => {
    const end = result => { ended = true; resolve(result); };
    child.on('error', error => end({ permanent: true, message: error.code === 'ENOENT'
      ? '没有找到 ssh 命令。Windows 请在“设置 → 系统 → 可选功能”里添加“OpenSSH 客户端”，macOS 自带。' : `无法启动 ssh（${error.code}）。` }));
    const finish = code => end(explain(tail, { ...options, code }));
    child.on('close', finish);
    // A ProxyCommand left behind by a killed ssh can keep stderr open, and 'close' would not come.
    child.on('exit', code => setTimeout(finish, 500, code));
  });
  const ready = (async () => {
    let told = false;
    while (!ended) {
      const answer = await probe(options.tunnelPort, options.localPort);
      if (ended) break;
      if (answer === 'ready') return true;
      if (answer !== 'closed' && !told) { told = true; onWaiting(answer); }
      await Promise.race([sleep(answer === 'closed' ? 300 : 3000), closed]);
    }
    return false;
  })();
  return { ready, closed, kill: signal => { if (!ended) child.kill(signal); } };
}
