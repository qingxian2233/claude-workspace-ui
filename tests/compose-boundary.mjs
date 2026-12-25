// Who can reach what, read from compose.yaml: each workspace has no network and nothing of the NAS service;
// nas-sync has no network and nothing but the exchange folders, the target folders, its state and its sockets; the
// WebDAV variant has one network and two secrets instead of target folders; the three accounts share
// nothing but the egress socket. By default the file itself is read. With CW_COMPOSE="docker compose" the
// configuration resolved by Compose is checked instead. The running containers are checked by
// tests/docker-boundary.sh and, in a deployment, by deploy/verify-egress.sh and deploy/verify-nas.sh.
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const file = fileURLToPath(new URL('../compose.yaml', import.meta.url));
function resolved() {
  const [command, ...args] = process.env.CW_COMPOSE.split(' ');
  return JSON.parse(execFileSync(command, [...args, '--project-name', 'cw', '-f', file, '--profile', 'nas', '--profile', 'nas-webdav', '--profile', 'second', '--profile', 'third', 'config', '--format', 'json'], { encoding: 'utf8', maxBuffer: 1e7, env: { EGRESS_TUNNEL_ADDRESS: '10.77.0.2/30', EGRESS_PEER_ADDRESS: '10.77.0.1', ...process.env } }));
}
const { services, networks = {} } = process.env.CW_COMPOSE ? resolved() : YAML.parse(readFileSync(file, 'utf8'), { merge: true });
const list = value => (Array.isArray(value) ? value : Object.keys(value || {}));
const mount = volume => (typeof volume === 'string' ? volume : `${volume.source}:${volume.target}${volume.read_only ? ':ro' : ''}`);
const view = Object.fromEntries(Object.entries(services).map(([name, item]) => [name, { networkMode: item.network_mode || '', networks: list(item.networks), ports: (item.ports || []).map(port => (typeof port === 'string' ? port : `${port.host_ip}:${port.published}:${port.target}`)),
  capAdd: (item.cap_add || []).toSorted(), capDrop: item.cap_drop || [], secrets: (item.secrets || []).map(secret => secret.source || secret).toSorted(), environment: list(item.environment), readOnly: item.read_only === true, privileged: Boolean(item.privileged || item.pid || item.ipc), profiles: item.profiles || [], user: item.user || '', mounts: (item.volumes || []).map(mount).toSorted(), name: item.container_name }]));
const nas = view['nas-sync']; const webdav = view['nas-sync-webdav']; const services_ = ['nas-sync', 'nas-sync-webdav'];
assert.deepEqual(Object.keys(view).sort(), ['egress', 'gateway', 'gateway-2', 'gateway-3', 'nas-sync', 'nas-sync-webdav', 'workspace', 'workspace-2', 'workspace-3']);

for (const [service, suffix, profiles] of [['workspace', '', []], ['workspace-2', '_2', ['second']], ['workspace-3', '_3', ['third']]]) {
  const item = view[service];
  assert.equal(item.networkMode, 'none', service + ' has no network'); assert.deepEqual([item.networks, item.ports, item.capAdd, item.secrets], [[], [], [], []]); assert.deepEqual(item.capDrop, ['ALL']); assert.equal(item.readOnly, true); assert.deepEqual(item.profiles, profiles);
  assert.deepEqual(item.mounts, [`claude_config${suffix}:/home/node/.claude`, `claude_http${suffix}:/run/claude-web`, 'egress_socket:/run/claude-egress:ro', `nas_exchange${suffix}:/workspace/exchange`, `nas_inbox${suffix}:/workspace/inbox:ro`, `workspace_data${suffix}:/workspace`, `workspace_state${suffix}:/home/node/.claude-web`]);
  assert.ok(!item.environment.some(name => /NAS/.test(name)), 'no NAS setting in a Claude container');
}
console.log('PASS  三个 Claude 工作容器：network_mode none，没有端口、网络、NAS 配置、NAS socket 或密钥');

const files = item => item.mounts.map(value => value.split(':')[0]);
for (const second of [view['workspace-2'], view['workspace-3']]) assert.deepEqual(files(view.workspace).filter(name => files(second).includes(name)), ['egress_socket']);
for (const gateway of [view['gateway-2'], view['gateway-3']]) assert.deepEqual(files(view.gateway).filter(name => files(gateway).includes(name)), []);
for (const [service, suffix] of [['gateway', ''], ['gateway-2', '_2'], ['gateway-3', '_3']]) { assert.deepEqual(view[service].mounts, [`claude_http${suffix}:/run/claude-web:ro`, `nas_http${suffix}:/run/nas-sync:ro`]); assert.deepEqual(view[service].networks, ['local_ingress']); assert.ok(view[service].ports.every(port => port.startsWith('127.0.0.1:'))); }
assert.notEqual(view.workspace.name, view['workspace-2'].name); assert.notEqual(view.workspace.name, view['workspace-3'].name); assert.notDeepEqual(view.gateway.ports, view['gateway-2'].ports); assert.notDeepEqual(view.gateway.ports, view['gateway-3'].ports);
console.log('PASS  三个账号：文件、Claude 登录、网页密钥、NAS socket 完全分开，只共用只读的出口 socket');
assert.equal(networks.local_ingress?.internal, undefined); assert.equal(networks.local_ingress?.driver, 'bridge'); assert.equal(networks.local_ingress?.driver_opts?.['com.docker.network.bridge.enable_ip_masquerade'], 'false');
console.log('PASS  网关只发布 loopback 入口；桥接网络关闭 NAT，不能直接出公网');

const own = ['nas_exchange:/exchange/1:ro', 'nas_exchange_2:/exchange/2:ro', 'nas_exchange_3:/exchange/3:ro', 'nas_http:/run/nas-sync/1', 'nas_http_2:/run/nas-sync/2', 'nas_http_3:/run/nas-sync/3', 'nas_state:/state'];
const folder = slot => (process.env.CW_COMPOSE ? new RegExp(`^(nas_unused|/.+):/library/${slot}$`) : new RegExp(`^\\$\\{NAS_FOLDER_${slot}:-nas_unused\\}:/library/${slot}$`));
const inboxes = ['nas_inbox:/inbox/1', 'nas_inbox_2:/inbox/2', 'nas_inbox_3:/inbox/3'];
assert.deepEqual(nas.mounts.filter(value => !value.includes(':/library/')), [...own, ...inboxes].toSorted()); const targets = nas.mounts.filter(value => value.includes(':/library/')).toSorted((a, b) => a.at(-1) - b.at(-1)); assert.equal(targets.length, 3); assert.match(targets[0], folder(1)); assert.match(targets[1], folder(2)); assert.match(targets[2], folder(3));
assert.equal(nas.networkMode, 'none'); assert.deepEqual([nas.networks, nas.ports, nas.capAdd, nas.secrets], [[], [], [], []]); assert.equal(nas.user, '1000:1000'); assert.deepEqual(nas.capDrop, ['ALL']); assert.equal(nas.readOnly, true); assert.deepEqual(nas.profiles, ['nas']);
console.log('PASS  nas-sync（本机文件夹）：没有网络、端口、特权和密钥；只能写三个账号的目标文件夹和 inbox；工作容器对 inbox 只读；默认不启用');

assert.deepEqual(webdav.mounts, own); assert.deepEqual(webdav.secrets, ['nas_ca', 'nas_cred_key']);
assert.deepEqual(webdav.networks, ['nas_uplink']); assert.deepEqual(webdav.ports, []); assert.deepEqual(webdav.capDrop, ['ALL']); assert.deepEqual(webdav.capAdd, ['NET_ADMIN', 'SETGID', 'SETUID']); assert.equal(webdav.readOnly, true); assert.deepEqual(webdav.profiles, ['nas-webdav']);
assert.ok([...nas.environment, ...webdav.environment].every(name => /^NAS_/.test(name) && !/PASS|TOKEN|SECRET|KEY|USER/.test(name)), 'no credential in the environment');
console.log('PASS  nas-sync-webdav：只挂载交换目录（只读）、自己的状态和 socket；没有端口；默认不启用');

for (const [name, item] of Object.entries(view)) {
  assert.equal(item.privileged, false, name); assert.ok(!item.mounts.some(value => /docker\.sock|\.ssh|^\/(home|root|etc)?:|^~/.test(value)), name + ' mounts nothing private of the host');
  if (!services_.includes(name)) { assert.ok(!item.networks.includes('nas_uplink'), name); assert.deepEqual(item.secrets, [], name); assert.ok(!files(item).includes('nas_state'), name); }
}
assert.deepEqual(view.egress.networks, ['egress_uplink']);
console.log('PASS  其他服务：不在 NAS 网络里，拿不到 NAS 密钥和状态；出口服务不变');

// The Docker test may run next to a deployment: no service keeps a deployment's container name or image tag.
const boundary = YAML.parse(readFileSync(new URL('./compose.boundary.yaml', import.meta.url), 'utf8'), { merge: true }).services;
for (const name of Object.keys(view)) { assert.match(boundary[name]?.image || '', /^cw-boundary-test/, name); assert.match(boundary[name]?.container_name || '', /^cw-boundary-test/, name); }
const compose = YAML.parse(readFileSync(file, 'utf8'), { merge: true }); for (const kind of ['volumes', 'networks']) for (const [name, item] of Object.entries(compose[kind])) assert.ok(!item?.name && !item?.external, name + ' belongs to its Compose project');
console.log('PASS  真实容器测试用自己的容器名、镜像标签、卷和网络，不碰同一台机器上的正式部署');

// The entry point of the workspace image must find what it imports in the layout the Dockerfile creates.
const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'); const [, entry] = /ENTRYPOINT \["node", "\/opt\/claude-workspace\/([^"]+)"\]/.exec(dockerfile);
for (const [, target] of readFileSync(new URL('../' + entry, import.meta.url), 'utf8').matchAll(/(?:from |import\()'(\.[^']+)'/g)) {
  const imported = path.posix.join(path.posix.dirname(entry), target);
  assert.ok(existsSync(new URL('../' + imported, import.meta.url)), `${entry} imports ${imported}, which does not exist`); assert.ok(dockerfile.includes(`COPY ${imported.split('/')[0]}/ ./${imported.split('/')[0]}/`), imported + ' is copied into the image');
}
// The backend is copied whole and shares two files with nas-sync; the image must contain what they need.
const [, copied] = /COPY ((?:nas-sync\/\S+ )+)\.\/nas-sync\//.exec(dockerfile); const shared = copied.trim().split(' ');
for (const name of ['backend/exchange-marks.mjs', 'backend/held-files.mjs', ...shared]) for (const [, target] of readFileSync(new URL('../' + name, import.meta.url), 'utf8').matchAll(/from '(\.[^']+)'/g)) { const imported = path.posix.join(path.posix.dirname(name), target); assert.ok(existsSync(new URL('../' + imported, import.meta.url)) && (imported.startsWith('backend/') || shared.includes(imported)), `${name} imports ${imported}, which is not in the workspace image`); }
console.log('PASS  工作容器入口导入的文件在镜像目录结构里都存在');
