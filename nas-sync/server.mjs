import net from 'node:net';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { loadConfig, readKey } from './config.mjs';
import { createNasSync } from './service.mjs';

if (process.platform !== 'linux') throw new Error('The NAS sync service runs on Linux only (see nas-sync/exchange.mjs)');
process.umask(0o077);
const config = loadConfig();
// The inbox is optional: without its volume the folder is only part of the image, and copies would reach nobody.
for (const item of config.accounts.values()) {
  const device = async file => (await fsp.stat(file).catch(() => null))?.dev;
  if (item.inboxDir && await device(item.inboxDir) === await device(path.dirname(item.inboxDir))) delete item.inboxDir;
}
const service = await createNasSync({ ...config, ...(config.mode === 'webdav' ? { key: readKey() } : {}) });

// Remove only a stale socket, never another kind of file and never one that is in use.
async function listen(server, socketPath) {
  await fsp.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const existing = await fsp.lstat(socketPath).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (existing) {
    if (!existing.isSocket()) throw new Error('A NAS sync socket path is occupied by another file');
    const active = await new Promise(resolve => { const probe = net.createConnection(socketPath); probe.once('connect', () => { probe.destroy(); resolve(true); }); probe.once('error', () => resolve(false)); });
    if (active) throw new Error('Another NAS sync service is already running');
    await fsp.unlink(socketPath);
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
}
for (const [account, server] of service.servers) await listen(server, config.accounts.get(account).socketPath);
console.log(`[nas-sync] ready on ${service.servers.size} private Unix socket(s)`);
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
  if (stopping) return; stopping = true;
  setTimeout(() => process.exit(1), 8000).unref();
  await service.stop(); process.exit(0);
});
