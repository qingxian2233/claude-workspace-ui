// Usage & settings service tests (backend/claude-service.mjs) with the scripted fake CLI and a temporary HOME.
// No model, no real ~/.claude. Usage: node tests/settings-service.mjs [results.json]
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClaudeService } from '../backend/claude-service.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
delete process.env.CLAUDE_CONFIG_DIR;   // tests use a temporary HOME; never the real Claude config
const FAKE = path.join(here, 'fixtures', 'fake-claude.mjs');
await fs.chmod(FAKE, 0o755).catch(() => {});
const out = process.argv[2];
const results = [];
async function test(name, fn) {
  const started = Date.now();
  try { const detail = await fn(); results.push({ test: name, pass: true, ms: Date.now() - started, ...(detail ? { detail } : {}) }); console.log('PASS ', name); }
  catch (error) { results.push({ test: name, pass: false, ms: Date.now() - started, error: error.stack?.split('\n').slice(0, 3).join(' | ') }); console.log('FAIL ', name, '\n    ', error.message.split('\n')[0]); }
}
async function env(initial, options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-settings-'));
  const home = path.join(base, 'home'); await fs.mkdir(path.join(home, '.claude'), { recursive: true });
  const file = path.join(home, '.claude', 'settings.json');
  if (initial !== undefined) await fs.writeFile(file, typeof initial === 'string' ? initial : JSON.stringify(initial, null, 2));
  const logFile = path.join(base, 'fake.jsonl'); await fs.writeFile(logFile, '');
  process.env.HOME = home; process.env.FAKE_LOG = logFile; process.env.FAKE_USAGE_SESSION = '81';
  // The workspace root is a temporary folder too: settings are read by a Claude Code started there.
  const requestedRoot = options.root || path.join(base, 'workspace'); await fs.mkdir(requestedRoot, { recursive: true });
  const root = await fs.realpath(requestedRoot);
  const service = createClaudeService({ ...options, claudePath: options.claudePath || FAKE, homeDir: home, workDir: path.join(base, 'cwd'), root });
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
  const spawns = async () => (await fs.readFile(logFile, 'utf8')).split('\n').filter(line => line.includes('"event":"spawn"')).length;
  // A project folder inside the workspace with its own .claude/settings.json (and optionally settings.local.json).
  const project = async (name, settings, local) => {
    const dir = path.join(root, name); await fs.mkdir(path.join(dir, '.claude'), { recursive: true });
    if (settings) await fs.writeFile(path.join(dir, '.claude', 'settings.json'), JSON.stringify(settings));
    if (local) await fs.writeFile(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify(local));
    return { cwd: dir, directory: name };
  };
  return { base, home, root, file, service, read, spawns, project };
}

await test('用量：只转出公开字段（无邮箱、无内部代号），数值与重置时间正确', async () => {
  const t = await env({});
  const usage = await t.service.usage();
  const text = JSON.stringify(usage);
  assert.ok(!/should-not-leak|@example\.com/.test(text), 'no e-mail');
  assert.ok(!/tangelo/.test(text), 'internal fields dropped');
  assert.equal(usage.subscriptionType, 'pro');
  assert.equal(usage.limits.find(item => item.kind === 'session').percent, 81);
  assert.equal(usage.limits.find(item => item.kind === 'session').severity, 'warning');
  assert.equal(usage.limits.find(item => item.kind === 'weekly_scoped').scope.model, 'Fable');
  assert.ok(Date.parse(usage.fiveHour.resets_at) > Date.now());
  assert.equal(usage.behaviors.week.recommendations[0].key, 'long_context');
  return { session: 81 };
});

await test('用量：并发请求只启动一次 Claude Code；60 秒内走缓存；10 秒内的强制刷新也走缓存', async () => {
  const t = await env({});
  const [a, b, c] = await Promise.all([t.service.usage(), t.service.usage(), t.service.usage({ refresh: true })]);
  assert.equal(await t.spawns(), 1, 'one process for concurrent requests');
  assert.equal(a.fetchedAt, b.fetchedAt); assert.equal(b.fetchedAt, c.fetchedAt);
  const again = await t.service.usage(); assert.equal(again.cached, true);
  const forced = await t.service.usage({ refresh: true }); assert.equal(forced.cached, true, 'refresh limited to every 10 s');
  assert.equal(await t.spawns(), 1);
});

await test('设置：读取当前值与可选项（模型、输出风格来自 Claude Code 初始化信息）', async () => {
  const t = await env({ theme: 'dark', model: 'sonnet', permissions: { defaultMode: 'plan', allow: ['Bash(ls)'] }, language: '中文' });
  const settings = await t.service.settings();
  assert.deepEqual(settings.values, { model: 'sonnet', effortLevel: 'high', defaultMode: 'plan', language: '中文', alwaysThinkingEnabled: false, outputStyle: 'default' });
  assert.deepEqual(settings.options.outputStyles, ['default', 'Concise', 'Explanatory']);
  assert.ok(settings.options.models.some(model => model.value === 'haiku'));
  assert.ok(!JSON.stringify(settings).includes('should-not-leak'), 'no e-mail in settings either');
});

await test('设置写入：每一项写到 settings.json 白名单键，其他键保留，返回值由 Claude Code 重新读取确认', async () => {
  const t = await env({ theme: 'dark', permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [] } });
  let result = await t.service.update('model', 'haiku'); assert.equal(result.values.model, 'haiku'); assert.equal(result.applied, true);
  result = await t.service.update('defaultMode', 'acceptEdits'); assert.equal(result.values.defaultMode, 'acceptEdits');
  result = await t.service.update('language', '  中文 '); assert.equal(result.values.language, '中文');
  result = await t.service.update('alwaysThinkingEnabled', true); assert.equal(result.values.alwaysThinkingEnabled, true);
  result = await t.service.update('outputStyle', 'Concise'); assert.equal(result.values.outputStyle, 'Concise');
  let file = await t.read();
  assert.deepEqual(file, { theme: 'dark', permissions: { allow: ['Bash(ls)'], defaultMode: 'acceptEdits' }, hooks: { Stop: [] }, model: 'haiku', language: '中文', alwaysThinkingEnabled: true, outputStyle: 'Concise' });
  // Back to the defaults removes the keys instead of writing placeholder values.
  await t.service.update('model', 'default'); await t.service.update('defaultMode', 'default'); await t.service.update('language', '');
  await t.service.update('alwaysThinkingEnabled', false); await t.service.update('outputStyle', 'default');
  file = await t.read();
  assert.deepEqual(file, { theme: 'dark', permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [] } });
  return { finalFile: file };
});

await test('思考强度：经 Claude Code 自己的 update_settings 写入当前默认模型（与 /effort 相同）；max 被拒绝', async () => {
  const t = await env({ model: 'sonnet' });
  const result = await t.service.update('effortLevel', 'xhigh');
  assert.equal(result.values.effortLevel, 'xhigh'); assert.equal(result.applied, true);
  assert.deepEqual((await t.read()).modelSettings, { 'fake-sonnet': { effortLevel: 'xhigh' } });
  await assert.rejects(t.service.update('effortLevel', 'max'), /单个对话/);
});

await test('非法值与不可修改的键被拒绝，文件不变（含 bypassPermissions）', async () => {
  const initial = { theme: 'dark', model: 'opus' };
  const t = await env(initial);
  await t.service.settings();
  for (const [key, value, pattern] of [['defaultMode', 'bypassPermissions', /不允许/], ['model', 'not-a-model', /不支持/], ['language', 'x'.repeat(41), /40/],
    ['alwaysThinkingEnabled', 'yes', /开或关/], ['outputStyle', 'Pirate', /没有这个/], ['theme', 'light', /~\/\.claude\.json/], ['apiKeyHelper', '/bin/sh', /不能在网页上修改/]]) {
    await assert.rejects(t.service.update(key, value), pattern, `${key}=${value}`);
  }
  assert.deepEqual(await t.read(), initial);
});

await test('并发修改两项：都保存，没有丢失', async () => {
  const t = await env({ theme: 'dark' });
  await Promise.all([t.service.update('model', 'haiku'), t.service.update('language', 'English'), t.service.update('outputStyle', 'Explanatory')]);
  const file = await t.read();
  assert.equal(file.model, 'haiku'); assert.equal(file.language, 'English'); assert.equal(file.outputStyle, 'Explanatory'); assert.equal(file.theme, 'dark');
});

await test('settings.json 损坏时不覆盖，明确报错', async () => {
  const t = await env('{ "model": "opus", ');
  await assert.rejects(t.service.update('model', 'haiku'), /不是有效的 JSON/);
  assert.equal(await fs.readFile(t.file, 'utf8'), '{ "model": "opus", ');
});

await test('Claude Code 不存在：用量和设置都给出真实原因，不抛出未处理异常', async () => {
  const t = await env({}, { claudePath: '/nonexistent/claude' });
  await assert.rejects(t.service.usage(), /找不到 Claude Code/);
  await assert.rejects(t.service.settings(), /找不到 Claude Code/);
});

await test('不留下对话记录：服务进程使用 --no-session-persistence，HOME 下没有 projects 记录', async () => {
  const t = await env({});
  await t.service.usage(); await t.service.settings(); await t.service.update('language', '中文');
  const log = (await fs.readFile(process.env.FAKE_LOG, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(log.filter(event => event.event === 'spawn').every(event => event.args.includes('--no-session-persistence')));
  assert.ok(!log.some(event => event.event === 'input' && event.type === 'user'), 'no user message, no model request');
  const projects = await fs.readdir(path.join(t.home, '.claude', 'projects')).catch(() => []);
  assert.equal(projects.length, 0);
});

await test('/config 全部选项：分组齐全；~/.claude.json 只读白名单键，不带出登录信息', async () => {
  const t = await env({ askUserQuestionTimeout: '5m' });
  await fs.writeFile(path.join(t.home, '.claude.json'), JSON.stringify({ autoCompactEnabled: false, theme: 'light', oauthAccount: { emailAddress: 'should-not-leak@example.com' }, userID: 'secret-user-id', projects: { '/x': {} } }));
  const config = await t.service.config();
  const items = Object.fromEntries(config.groups.flatMap(group => group.items).map(item => [item.key, item]));
  assert.ok(Object.keys(items).length >= 40, 'all /config options listed: ' + Object.keys(items).length);
  assert.equal(items.askUserQuestionTimeout.value, '5m'); assert.equal(items.askUserQuestionTimeout.writable, true);
  assert.equal(items.autoCompactEnabled.value, false); assert.equal(items.autoCompactEnabled.writable, false); assert.equal(items.autoCompactEnabled.storage, 'global');
  assert.equal(items.theme.value, 'light');
  assert.equal(items.idleCompaction.value, true); assert.equal(items.idleCompaction.isDefault, true);
  const text = JSON.stringify(config);
  assert.ok(!/should-not-leak|secret-user-id|oauthAccount|projects/.test(text), 'nothing else from ~/.claude.json');
  return { items: Object.keys(items).length, writable: Object.values(items).filter(item => item.writable).length };
});

await test('/config 写入：枚举、嵌套键、只存 false 的开关；改回默认即删除键；~/.claude.json 的项被拒绝', async () => {
  const t = await env({ theme: 'dark' });
  await fs.writeFile(path.join(t.home, '.claude.json'), '{"autoCompactEnabled":true}');
  let result = await t.service.update('askUserQuestionTimeout', '10m'); assert.equal(result.item.value, '10m'); assert.equal(result.applied, true);
  result = await t.service.update('worktree.baseRef', 'head'); assert.equal(result.item.value, 'head');
  result = await t.service.update('promptSuggestionEnabled', false); assert.equal(result.item.value, false);
  assert.deepEqual(await t.read(), { theme: 'dark', askUserQuestionTimeout: '10m', worktree: { baseRef: 'head' }, promptSuggestionEnabled: false });
  await t.service.update('askUserQuestionTimeout', 'never'); await t.service.update('worktree.baseRef', 'fresh'); await t.service.update('promptSuggestionEnabled', true);
  assert.deepEqual(await t.read(), { theme: 'dark' }, 'defaults remove the keys (and the emptied worktree object)');
  await assert.rejects(t.service.update('autoCompactEnabled', false), /~\/\.claude\.json/);
  await assert.rejects(t.service.update('timeFormat', 'martian'), /不支持/);
  assert.equal(await fs.readFile(path.join(t.home, '.claude.json'), 'utf8'), '{"autoCompactEnabled":true}', '~/.claude.json untouched');
});

await test('CLAUDE_CONFIG_DIR 规则：配置目录里的 settings.json 与 .claude.json（与 Claude Code 相同）', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-configdir-'));
  const home = path.join(base, 'home'); const configDir = path.join(base, 'config');
  await fs.mkdir(home, { recursive: true }); await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, '.claude.json'), JSON.stringify({ autoCompactEnabled: false }));
  await fs.writeFile(path.join(home, '.claude.json'), JSON.stringify({ autoCompactEnabled: true }));
  process.env.HOME = configDir.replace(/\/config$/, '/config-home');   // fake CLI reads HOME/.claude; keep it away from both
  const root = path.join(base, 'workspace'); await fs.mkdir(root, { recursive: true });
  const service = createClaudeService({ claudePath: FAKE, homeDir: home, configDir, workDir: path.join(base, 'cwd'), root: await fs.realpath(root) });
  const config = await service.config();
  const auto = config.groups.flatMap(group => group.items).find(item => item.key === 'autoCompactEnabled');
  assert.equal(auto.value, false, 'read from <configDir>/.claude.json, not ~/.claude.json');
  await service.update('timeFormat', '24-hour');
  assert.equal(JSON.parse(await fs.readFile(path.join(configDir, 'settings.json'), 'utf8')).timeFormat, '24-hour', 'written to <configDir>/settings.json');
  await assert.rejects(fs.access(path.join(home, '.claude', 'settings.json')), 'nothing written under ~/.claude');
});

await test('思考强度默认值不能是 max（只能用于单个对话）', async () => {
  const t = await env({});
  await assert.rejects(t.service.update('effortLevel', 'max'), /单个对话/);
  const settings = await t.service.settings();
  assert.deepEqual(settings.options.models.find(model => model.value === 'haiku').effortLevels, ['low', 'medium', 'high'], 'per-model levels from list_models');
});

await test('面板：记忆、MCP、权限、技能、Hooks、子代理、状态、上下文都能读取；去掉邮箱与内部地址，路径显示为 ~ 和 /workspace', async () => {
  const root = path.join(os.tmpdir(), 'cw-panels-root-' + process.pid); await fs.mkdir(root, { recursive: true });
  const t = await env({}, { root });
  const shown = {};
  for (const name of ['memory', 'mcp', 'permissions', 'skills', 'hooks', 'agents', 'status', 'context']) shown[name] = await t.service.panel(name);
  const text = JSON.stringify(shown);
  assert.ok(!/should-not-leak|uds:|Peer address|Email/.test(text), 'no e-mail or socket');
  assert.ok(!text.includes(t.home) && !text.includes(root), 'no real paths');
  assert.equal(shown.memory.files[0].path, '~/.claude/CLAUDE.md', 'user memory path'); assert.equal(shown.memory.files[1].path, '/workspace/CLAUDE.md', 'project memory path');
  assert.equal(shown.mcp.servers[0].name, 'fake-docs', 'mcp'); assert.equal(shown.permissions.rules[0].rule, 'Bash(ls)', 'permissions');
  assert.equal(shown.agents.agents[0].name, 'Explore', 'agents'); assert.equal(shown.context.totalTokens, 15000, 'context');
  await assert.rejects(t.service.panel('secrets'), /没有这个面板/);
  return { panels: Object.keys(shown) };
});

/* ── v1.4.1 review R3: the user default and the value in force in a project are different answers ── */
const PROJECT = '项目设置（.claude/settings.json）'; const LOCAL = '项目本地设置（.claude/settings.local.json）';
await test('R3 用户与项目同键不同值：分别返回你的默认值和项目实际生效值，来源为项目设置', async () => {
  const t = await env({ language: 'USER_SCOPE', permissions: { defaultMode: 'default' } });
  const scope = await t.project('app', { language: 'PROJECT_SCOPE', permissions: { defaultMode: 'plan' } });
  const s = await t.service.settings(scope);
  assert.deepEqual(s.scope, { directory: 'app', path: '/workspace/app' });
  assert.equal(s.userValues.language, 'USER_SCOPE'); assert.equal(s.values.language, 'PROJECT_SCOPE');
  assert.equal(s.userValues.defaultMode, 'default'); assert.equal(s.values.defaultMode, 'plan');
  assert.equal(s.sourceOf.language, 'projectSettings'); assert.equal(s.sourceOf.defaultMode, 'projectSettings');
  assert.ok(s.overridden.includes('language') && s.overridden.includes('defaultMode'), 'both layers define the key: still overridden');
  assert.equal(s.overriddenBy.language, PROJECT); assert.equal(s.overriddenBy.defaultMode, PROJECT);
  return { userValues: { language: s.userValues.language, defaultMode: s.userValues.defaultMode }, values: { language: s.values.language, defaultMode: s.values.defaultMode }, overriddenBy: s.overriddenBy };
});

await test('R3 项目本地设置：settings.local.json 优先于项目设置，来源标为项目本地设置', async () => {
  const t = await env({ language: 'USER_SCOPE' });
  const scope = await t.project('app', { language: 'PROJECT_SCOPE' }, { language: 'LOCAL_SCOPE', outputStyle: 'Concise' });
  const s = await t.service.settings(scope);
  assert.equal(s.values.language, 'LOCAL_SCOPE'); assert.equal(s.userValues.language, 'USER_SCOPE');
  assert.equal(s.sourceOf.language, 'localSettings'); assert.equal(s.overriddenBy.language, LOCAL);
  assert.equal(s.values.outputStyle, 'Concise'); assert.equal(s.userValues.outputStyle, 'default'); assert.equal(s.overriddenBy.outputStyle, LOCAL);
  return { values: s.values.language, overriddenBy: s.overriddenBy };
});

await test('R3 无项目覆盖：生效值等于默认值，不报覆盖；根目录不读服务目录', async () => {
  const t = await env({ language: 'USER_SCOPE', permissions: { defaultMode: 'acceptEdits' } });
  // A settings file in the service's own working folder must not count as a project.
  await fs.mkdir(path.join(t.base, 'cwd', '.claude'), { recursive: true });
  await fs.writeFile(path.join(t.base, 'cwd', '.claude', 'settings.json'), JSON.stringify({ language: 'SERVICE_DIR' }));
  const root = await t.service.settings({ cwd: t.root, directory: '' });
  assert.deepEqual(root.overridden, []); assert.deepEqual(root.overriddenBy, {});
  assert.equal(root.values.language, 'USER_SCOPE'); assert.equal(root.values.defaultMode, 'acceptEdits');
  assert.equal(root.scope.path, '/workspace');
  const plain = await t.project('plain');
  const inPlain = await t.service.settings(plain);
  assert.deepEqual(inPlain.overridden, []); assert.equal(inPlain.values.language, 'USER_SCOPE');
  return { overridden: root.overridden };
});

await test('R3 写入用户默认但被项目覆盖：saved=true、effectiveMatches=false，返回实际生效值和来源', async () => {
  const t = await env({});
  const scope = await t.project('app', { permissions: { defaultMode: 'plan' }, language: 'PROJECT_SCOPE' });
  const mode = await t.service.update('defaultMode', 'acceptEdits', scope);
  assert.equal(mode.saved, true); assert.equal(mode.effectiveMatches, false);
  assert.equal(mode.effective, 'plan'); assert.equal(mode.overriddenBy, PROJECT);
  assert.equal(mode.userValues.defaultMode, 'acceptEdits'); assert.equal(mode.values.defaultMode, 'plan');
  assert.equal((await t.read()).permissions.defaultMode, 'acceptEdits', 'the user file holds the new default');
  const language = await t.service.update('language', 'USER_NEW', scope);
  assert.equal(language.saved, true); assert.equal(language.effectiveMatches, false); assert.equal(language.effective, 'PROJECT_SCOPE');
  // The same write seen from the workspace root (no project settings) is in force there.
  const atRoot = await t.service.update('defaultMode', 'acceptEdits', { cwd: t.root, directory: '' });
  assert.equal(atRoot.saved, true); assert.equal(atRoot.effectiveMatches, true); assert.equal(atRoot.overriddenBy, null);
  return { project: { saved: mode.saved, effectiveMatches: mode.effectiveMatches, effective: mode.effective, overriddenBy: mode.overriddenBy }, root: { effectiveMatches: atRoot.effectiveMatches } };
});

await test('R3 /config：同键两层都有时按项目判定覆盖；写入返回默认值与项目生效值', async () => {
  const t = await env({ spinnerTipsEnabled: true });
  const scope = await t.project('app', { spinnerTipsEnabled: false });
  const config = await t.service.config(scope);
  const item = config.groups.flatMap(group => group.items).find(entry => entry.key === 'spinnerTipsEnabled');
  assert.equal(item.userValue, true); assert.equal(item.value, false);
  assert.equal(item.source, 'projectSettings'); assert.equal(item.overridden, true); assert.equal(item.overriddenBy, PROJECT);
  const saved = await t.service.update('spinnerTipsEnabled', true, scope);
  assert.equal(saved.saved, true); assert.equal(saved.effectiveMatches, false); assert.equal(saved.effective, false); assert.equal(saved.overriddenBy, PROJECT);
  const rootConfig = await t.service.config({ cwd: t.root, directory: '' });
  const rootItem = rootConfig.groups.flatMap(group => group.items).find(entry => entry.key === 'spinnerTipsEnabled');
  assert.equal(rootItem.overridden, false); assert.equal(rootItem.value, true);
  return { project: { userValue: item.userValue, value: item.value, overriddenBy: item.overriddenBy }, root: rootItem.value };
});

await test('R3 思考强度：默认值写给你的默认模型，项目覆盖模型时显示该项目实际生效的强度', async () => {
  const t = await env({ model: 'sonnet' });
  const scope = await t.project('app', { model: 'haiku', modelSettings: { 'fake-haiku': { effortLevel: 'low' } } });
  const result = await t.service.update('effortLevel', 'xhigh', scope);
  assert.deepEqual((await t.read()).modelSettings, { 'fake-sonnet': { effortLevel: 'xhigh' } }, 'saved for the user model, not the project one');
  assert.equal(result.values.model, 'haiku'); assert.equal(result.values.effortLevel, 'low', 'in force in the project');
  assert.equal(result.effectiveMatches, false); assert.equal(result.overriddenBy, PROJECT);
  return { saved: (await t.read()).modelSettings, effective: result.values.effortLevel };
});

/* ── v1.4.2 review R3-B: the user's default effort belongs to the user's model, not the folder's ── */
const effortOf = (file, model) => file.modelSettings?.[model]?.effortLevel;
await test('R3-B 用户 Opus、项目 Haiku 且默认强度不同：你的默认值按 Opus 读，项目生效值按 Haiku 读', async () => {
  const t = await env({ model: 'opus', modelSettings: { 'fake-opus': { effortLevel: 'low' }, 'fake-haiku': { effortLevel: 'high' } } });
  const scope = await t.project('app', { model: 'haiku' });
  const s = await t.service.settings(scope);
  assert.equal(s.userValues.model, 'opus'); assert.equal(s.userResolvedModel, 'fake-opus'); assert.equal(s.userValues.effortLevel, 'low');
  assert.equal(s.values.model, 'haiku'); assert.equal(s.resolvedModel, 'fake-haiku'); assert.equal(s.values.effortLevel, 'high');
  assert.deepEqual(s.models, { user: { value: 'opus', resolved: 'fake-opus' }, effective: { value: 'haiku', resolved: 'fake-haiku', source: 'projectSettings' } });
  assert.match(s.overriddenBy.effortLevel, /项目设置.*haiku/, 'the folder effort differs because the project picked another model');
  return { userValues: { model: s.userValues.model, effortLevel: s.userValues.effortLevel }, values: { model: s.values.model, effortLevel: s.values.effortLevel }, overriddenBy: s.overriddenBy.effortLevel };
});

await test('R3-B 保存默认强度：写入你的模型（Opus），其他模型保留；saved=true、effectiveMatches=false', async () => {
  const t = await env({ model: 'opus', modelSettings: { 'fake-opus': { effortLevel: 'low' }, 'fake-haiku': { effortLevel: 'high' } } });
  const scope = await t.project('app', { model: 'haiku' });
  const r = await t.service.update('effortLevel', 'medium', scope);
  const file = await t.read();
  assert.equal(effortOf(file, 'fake-opus'), 'medium', 'written for the user model'); assert.equal(effortOf(file, 'fake-haiku'), 'high', 'the project model is kept');
  assert.equal(r.saved, true); assert.equal(r.userValues.effortLevel, 'medium');
  assert.equal(r.effectiveMatches, false); assert.equal(r.effective, 'high'); assert.match(r.overriddenBy, /haiku/);
  return { saved: r.saved, effectiveMatches: r.effectiveMatches, effective: r.effective, file: file.modelSettings };
});

await test('R3-B 用户没有显式 model：按默认模型的键读写', async () => {
  const t = await env({ modelSettings: { 'fake-default': { effortLevel: 'low' }, 'fake-haiku': { effortLevel: 'high' } } });
  const scope = await t.project('app', { model: 'haiku' });
  const s = await t.service.settings(scope);
  assert.equal(s.userValues.model, 'default'); assert.equal(s.userResolvedModel, 'fake-default'); assert.equal(s.userValues.effortLevel, 'low');
  assert.equal(s.values.effortLevel, 'high');
  const r = await t.service.update('effortLevel', 'xhigh', scope);
  const file = await t.read();
  assert.equal(effortOf(file, 'fake-default'), 'xhigh'); assert.equal(effortOf(file, 'fake-haiku'), 'high');
  assert.equal(r.saved, true); assert.equal(r.effectiveMatches, false);
  return { userEffort: s.userValues.effortLevel, afterSave: file.modelSettings };
});

await test('R3-B 项目本地设置覆盖模型：生效值按本地模型，你的默认值不变', async () => {
  const t = await env({ model: 'opus', modelSettings: { 'fake-opus': { effortLevel: 'low' }, 'fake-sonnet': { effortLevel: 'xhigh' } } });
  const scope = await t.project('app', { model: 'haiku' }, { model: 'sonnet' });
  const s = await t.service.settings(scope);
  assert.equal(s.values.model, 'sonnet'); assert.equal(s.values.effortLevel, 'xhigh'); assert.equal(s.models.effective.source, 'localSettings');
  assert.equal(s.userValues.effortLevel, 'low'); assert.match(s.overriddenBy.effortLevel, /项目本地设置.*sonnet/);
  return { values: s.values.effortLevel, userValues: s.userValues.effortLevel };
});

await test('R3-B 修改你的默认模型后，默认强度跟着换到新模型的键', async () => {
  const t = await env({ model: 'opus', modelSettings: { 'fake-opus': { effortLevel: 'low' }, 'fake-sonnet': { effortLevel: 'xhigh' } } });
  const scope = await t.project('app', { model: 'haiku' });
  let r = await t.service.update('model', 'sonnet', scope);
  assert.equal(r.userValues.model, 'sonnet'); assert.equal(r.userValues.effortLevel, 'xhigh', 'now the sonnet key');
  r = await t.service.update('effortLevel', 'medium', scope);
  const file = await t.read();
  assert.equal(effortOf(file, 'fake-sonnet'), 'medium'); assert.equal(effortOf(file, 'fake-opus'), 'low', 'opus kept'); assert.equal(r.saved, true);
  return { file: file.modelSettings };
});

await test('R3-B 项目不覆盖模型：默认值与生效值一致，不报覆盖', async () => {
  const t = await env({ model: 'opus', modelSettings: { 'fake-opus': { effortLevel: 'low' } } });
  const scope = await t.project('plain');
  const s = await t.service.settings(scope);
  assert.equal(s.userValues.effortLevel, 'low'); assert.equal(s.values.effortLevel, 'low'); assert.ok(!s.overridden.includes('effortLevel'));
  const r = await t.service.update('effortLevel', 'high', scope);
  assert.equal(r.saved, true); assert.equal(r.effectiveMatches, true);
  return { effectiveMatches: r.effectiveMatches };
});

const summary = { kind: 'usage & settings service (backend module + scripted fake CLI, temporary HOME)', realClaudeUsed: false, date: new Date().toISOString(),
  passed: results.filter(r => r.pass).length, failed: results.filter(r => !r.pass).length, tests: results };
if (out) await fs.writeFile(out, JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
process.exit(summary.failed ? 1 : 0);
