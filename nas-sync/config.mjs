// Administrator configuration of the NAS sync service. Everything that decides WHERE data goes is read here,
// at start-up, from the deployment's environment — never from a browser request.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { checkRelative } from './exchange.mjs';

export class ConfigError extends Error {}

// Addresses that can never be a NAS: this container, "any", cloud metadata / link-local, multicast, reserved.
export function checkAddress(address) {
  if (net.isIPv4(address) !== true) throw new ConfigError('NAS_IPS must list IPv4 addresses');
  const [a, b] = address.split('.').map(Number);
  if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224) throw new ConfigError('NAS_IPS must not contain a loopback, link-local, multicast or reserved address');
  return address;
}

export function parseEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new ConfigError('NAS_WEBDAV_URL is not a valid URL'); }
  if (url.protocol !== 'https:') throw new ConfigError('NAS_WEBDAV_URL must use https');
  if (url.username || url.password) throw new ConfigError('NAS_WEBDAV_URL must not contain credentials');
  if (url.search || url.hash || value.includes('?') || value.includes('#')) throw new ConfigError('NAS_WEBDAV_URL must not contain a query or fragment');
  if (url.hostname.startsWith('[')) throw new ConfigError('NAS_WEBDAV_URL must not use an IPv6 literal');
  const base = segments(decodeURIComponent(url.pathname), 'NAS_WEBDAV_URL path');
  return { origin: url.origin, host: url.host, hostname: url.hostname, port: Number(url.port || 443), base };
}

function segments(value, label) {
  const clean = String(value).replace(/^\/+|\/+$/g, '');
  if (!clean) return [];
  try { return checkRelative(clean); } catch { throw new ConfigError(`${label} contains an unsafe segment`); }
}

const positive = (env, name, fallback) => {
  if (env[name] === undefined || env[name] === '') return fallback;
  const value = Number(env[name]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive integer`);
  return value;
};

// The two modes: “folder” writes to a directory of this machine, “webdav” to a NAS elsewhere.
function loadMode(env) {
  const mode = env.NAS_MODE || 'webdav';
  if (!['folder', 'webdav'].includes(mode)) throw new ConfigError('NAS_MODE must be folder or webdav');
  return mode;
}

const ACCOUNT = /^[^\u0000-\u001f\u007f]{1,64}$/;
const SLOTS = [1, 2, 3];

// Every account is one numbered slot: its own NAS folder, its own exchange volume and its own socket, which
// only that account's gateway can open. A slot without a NAS folder is off.
function loadAccounts(env, mode) {
  const accounts = new Map(); const setting = mode === 'folder' ? 'NAS_FOLDER_' : 'NAS_REMOTE_DIR_';
  for (const slot of SLOTS) {
    if (!env[setting + slot]) continue;
    const name = env[`NAS_ACCOUNT_${slot}`] || '';
    if (!ACCOUNT.test(name) || name !== name.trim()) throw new ConfigError(`NAS_ACCOUNT_${slot} is not a valid account name`);
    if (accounts.has(name)) throw new ConfigError('Two accounts must not have the same name');
    const local = { exchangeDir: path.join(env.NAS_EXCHANGE_ROOT || '/exchange', String(slot)), socketPath: path.join(env.NAS_SOCKET_ROOT || '/run/nas-sync', String(slot), 'http.sock') };
    // The host path is only shown to the user; what is written to is the directory mounted for this slot.
    if (mode === 'folder') { accounts.set(name, { folder: path.join(env.NAS_LIBRARY_ROOT || '/library', String(slot)), label: env[setting + slot], inboxDir: path.join(env.NAS_INBOX_ROOT || '/inbox', String(slot)), ...local }); continue; }
    const remoteDir = segments(env[`NAS_REMOTE_DIR_${slot}`], `NAS_REMOTE_DIR_${slot}`);
    if (!remoteDir.length) throw new ConfigError(`NAS_REMOTE_DIR_${slot} must name a dedicated folder, not the NAS root`);
    accounts.set(name, { remoteDir, ...local });
  }
  if (!accounts.size) throw new ConfigError(`No NAS folder is configured (${setting}1)`);
  if (mode === 'webdav') checkSeparate([...accounts.values()].map(account => account.remoteDir));
  return accounts;
}
// No account's folder may be, or lie inside, another's. Compared as a case-insensitive NAS would.
export function checkSeparate(folders) {
  const keys = folders.map(parts => '/' + parts.join('/').normalize('NFC').toLowerCase() + '/');
  if (keys.some((key, index) => keys.some((other, at) => at !== index && other.startsWith(key)))) throw new ConfigError('The NAS folders of two accounts must not be the same or contain each other');
}

function loadEndpoint(env) {
  const addresses = [...new Set(String(env.NAS_IPS || '').split(',').map(item => checkAddress(item.trim())))];
  if (addresses.length > 8) throw new ConfigError('NAS_IPS lists too many addresses');
  const endpoint = { ...parseEndpoint(env.NAS_WEBDAV_URL || ''), addresses };
  if (net.isIP(endpoint.hostname) && addresses.join() !== endpoint.hostname) throw new ConfigError('NAS_IPS must equal the address in NAS_WEBDAV_URL');
  return { ...endpoint, ca: (env.NAS_CA_PEM || '').trim() || undefined };
}
export function loadConfig(env = process.env) {
  const mode = loadMode(env);
  return {
    mode, ...(mode === 'webdav' ? { endpoint: loadEndpoint(env) } : {}),
    accounts: loadAccounts(env, mode),
    // Each mode keeps its own tasks: what is on the NAS says nothing about the local folder.
    stateDir: path.join(env.NAS_STATE_DIR || '/state', mode),
    limits: { fileBytes: positive(env, 'NAS_MAX_FILE_MB', 2048) * 1024 ** 2, taskBytes: positive(env, 'NAS_MAX_TASK_MB', 10240) * 1024 ** 2, taskFiles: positive(env, 'NAS_MAX_TASK_FILES', 500) },
  };
}

// The encryption key comes over an inherited pipe from the root start script (which read the Docker secret),
// so it is in neither the environment nor a file this unprivileged process has to be able to open.
export function readKey(env = process.env) {
  const fd = Number(env.NAS_KEY_FD);
  if (!Number.isInteger(fd) || fd < 3) throw new ConfigError('NAS_KEY_FD is not set');
  try { return parseKey(fs.readFileSync(fd, 'utf8')); } finally { fs.closeSync(fd); }
}
export function parseKey(text) {
  const clean = String(text).trim();
  if (!/^[0-9a-f]{64}$/i.test(clean)) throw new ConfigError('The NAS credential key must be 64 hexadecimal characters (32 bytes)');
  return Buffer.from(clean, 'hex');
}
