// Claude Workspace — usage and settings service.
//
// Reads plan usage and Claude Code settings the same way the desktop app / `/usage` do: by asking
// Claude Code itself through its control protocol (get_usage, get_settings, update_settings) in a
// short-lived `claude -p --no-session-persistence` process. No model request is made, no conversation
// is recorded, and the login files (~/.claude.json, credentials) are never read or written here.
//
// Writes: effortLevel goes through Claude Code's own writer (update_settings → userSettings, exactly what
// /effort saves). The other editable keys are a fixed allow-list in ~/.claude/settings.json, merged with an
// atomic write that keeps every other key; the result is then re-read through get_settings so the page
// only ever shows what Claude Code actually reports.
import { spawn as nodeSpawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';

export class ServiceError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'];
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'];   // persistable defaults; 'max' is session-only in Claude Code
export const SESSION_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const TIMEOUTS = ['60s', '5m', '10m', 'never'];
// Every /config option of Claude Code 2.1.316, with where Claude Code keeps it (read from its /config source):
//   user   → ~/.claude/settings.json: the page may change it (validated here, other keys untouched)
//   global → ~/.claude.json: holds the login too, so the page only shows the value; change it in the terminal's /config
//   cloud  → cloud / remote-control features that need consent in the terminal: shown read-only
// For 'user' keys a value equal to the default removes the key, as Claude Code itself does.
export const CONFIG_GROUPS = [
  { id: 'conversation', label: '对话行为', items: [
    { key: 'autoContinueAtUsageLimit', label: '达到额度上限后自动继续', description: '额度重置后自动继续未完成的任务。', type: 'boolean', default: true, storage: 'user', cli: 'Continue automatically at usage limit' },
    { key: 'idleCompaction', label: '空闲时压缩上下文', description: '会话闲置时提前压缩较早的内容。', type: 'boolean', default: true, storage: 'user', cli: 'Idle compaction' },
    { key: 'precomputeCompactionEnabled', label: '预先计算压缩', description: '在接近上限前提前准备压缩，减少等待。', type: 'boolean', default: true, storage: 'user', cli: 'Precompute compaction' },
    { key: 'awaySummaryEnabled', label: '会话回顾', description: '离开一段时间后回来时，先给出进展摘要。', type: 'boolean', default: true, storage: 'user', cli: 'Session recap' },
    { key: 'promptSuggestionEnabled', label: '提示建议', description: '在输入框下方给出可能的下一步。', type: 'boolean', default: true, storage: 'user', cli: 'Prompt suggestions' },
    { key: 'modelProposedGoals', label: 'Claude 主动提出目标', description: '让 Claude 为较长的任务提议 /goal。', type: 'enum', options: ['auto', 'alwaysAsk', 'disabled'], default: 'auto', storage: 'user', cli: 'Claude-proposed goals' },
    { key: 'askUserQuestionTimeout', label: '提问自动继续', description: 'Claude 提问后无人回答多久，就按已选内容继续。', type: 'enum', options: TIMEOUTS, default: 'never', storage: 'user', cli: 'Question auto-continue timeout' },
    { key: 'dialogExpiry', label: '确认框过期时间', description: '权限等确认框保留多久。', type: 'enum', options: ['default', ...TIMEOUTS], default: 'default', storage: 'user', cli: 'Dialog expiry' },
    { key: 'useAutoModeDuringPlan', label: '规划时使用自动判断', description: '“只做规划”模式下也用分类器决定是否需要确认。', type: 'boolean', default: true, storage: 'user', cli: 'Use auto mode during plan' },
    { key: 'autoCompactEnabled', label: '自动压缩', description: '上下文快满时自动压缩。', type: 'boolean', default: true, storage: 'global', cli: 'Auto-compact' },
    { key: 'fileCheckpointingEnabled', label: '代码回退（检查点）', description: '记录文件改动，以便 /rewind 回退。', type: 'boolean', default: true, storage: 'global', cli: 'Rewind code (checkpoints)' },
  ] },
  { id: 'features', label: '功能', items: [
    { key: 'enableWorkflows', label: '动态工作流', description: '允许 Claude 把大任务拆成多个并行的子任务。', type: 'boolean', default: null, storage: 'user', cli: 'Dynamic workflows' },
    { key: 'workflowKeywordTriggerEnabled', label: 'Ultracode 关键词触发', description: '提示词里出现关键词时启用工作流。', type: 'boolean', default: true, storage: 'user', cli: 'Ultracode keyword trigger' },
    { key: 'enableArtifact', label: 'Artifacts', description: '允许 Claude 发布可分享的网页成果。', type: 'boolean', default: null, storage: 'user', cli: 'Artifacts' },
    { key: 'worktree.baseRef', label: '工作树基准', description: '新建 git 工作树时从哪里开始：最新远端（fresh）或当前提交（head）。', type: 'enum', options: ['fresh', 'head'], default: 'fresh', storage: 'user', cli: 'Worktree base ref' },
    { key: 'feedbackDrafts', label: 'Claude 起草的反馈', description: 'Claude 起草问题反馈时如何提示你。', type: 'enum', options: ['notify', 'quiet', 'off'], default: 'notify', storage: 'user', cli: 'Claude-drafted feedback' },
  ] },
  { id: 'display', label: '显示（原生终端）', note: '这些选项只影响原生终端里的 Claude Code 界面。', items: [
    { key: 'timeFormat', label: '时间格式', type: 'enum', options: ['auto', '12-hour', '24-hour', '24-hour-utc'], default: 'auto', storage: 'user', cli: 'Time format' },
    { key: 'defaultView', label: '默认视图', type: 'enum', options: ['default', 'transcript', 'chat'], default: 'default', storage: 'user', cli: 'Default view' },
    { key: 'spinnerTipsEnabled', label: '显示小提示', type: 'boolean', default: true, storage: 'user', cli: 'Show tips' },
    { key: 'prefersReducedMotion', label: '减少动画', type: 'boolean', default: false, storage: 'user', cli: 'Reduce motion' },
    { key: 'theme', label: '主题', type: 'text', storage: 'global', cli: 'Theme' },
    { key: 'editorMode', label: '编辑器模式', type: 'text', storage: 'global', cli: 'Editor mode' },
    { key: 'showTurnDuration', label: '显示每轮用时', type: 'boolean', storage: 'global', cli: 'Show turn duration' },
    { key: 'showMessageTimestamps', label: '显示消息时间', type: 'boolean', storage: 'global', cli: 'Show message timestamps' },
    { key: 'terminalProgressBarEnabled', label: '终端进度条', type: 'boolean', storage: 'global', cli: 'Terminal progress bar' },
    { key: 'showStatusInTerminalTab', label: '在终端标签显示状态', type: 'boolean', storage: 'global', cli: 'Show status in terminal tab' },
    { key: 'respectGitignore', label: '文件选择器遵循 .gitignore', type: 'boolean', storage: 'global', cli: 'Respect .gitignore in file picker' },
    { key: 'copyFullResponse', label: '跳过 /copy 的选择', type: 'boolean', storage: 'global', cli: 'Skip the /copy picker' },
    { key: 'copyOnSelect', label: '选中即复制', type: 'boolean', storage: 'global', cli: 'Copy on select' },
    { key: 'diffTool', label: '差异查看工具', type: 'text', storage: 'global', cli: 'Diff tool' },
    { key: 'defaultToAgentsView', label: '默认打开 agents 视图', type: 'boolean', storage: 'global', cli: 'Open agents view by default' },
  ] },
  { id: 'notifications', label: '通知与集成', items: [
    { key: 'preferredNotifChannel', label: '本地通知方式', type: 'text', storage: 'global', cli: 'Local notifications' },
    { key: 'inputNeededNotifEnabled', label: '需要操作时推送', type: 'boolean', storage: 'global', cli: 'Push when actions required' },
    { key: 'agentPushNotifEnabled', label: 'Claude 决定时推送', type: 'boolean', storage: 'global', cli: 'Push when Claude decides' },
    { key: 'autoConnectIde', label: '自动连接 IDE', type: 'boolean', storage: 'global', cli: 'Auto-connect to IDE (external terminal)' },
    { key: 'autoInstallIdeExtension', label: '自动安装 IDE 扩展', type: 'boolean', storage: 'global', cli: 'Auto-install IDE extension' },
    { key: 'autoUpdatesChannel', label: '自动更新通道', type: 'text', storage: 'readonly', cli: 'Auto-update channel', note: '由安装方式决定，这个容器的 Claude Code 版本由镜像固定。' },
  ] },
  { id: 'cloud', label: '云端与远程', note: '这些功能需要在终端里确认授权，网页只显示状态。', items: [
    { key: 'remoteControl', label: '所有会话启用 Remote Control', type: 'text', storage: 'cloud', cli: 'Enable Remote Control for all sessions' },
    { key: 'remoteHomeSettingsMode', label: '云端会话使用本机设置', type: 'text', storage: 'global', cli: "Use this machine's settings in cloud sessions" },
    { key: 'unattendedServing', label: '允许云端会话在本机执行命令', type: 'text', storage: 'cloud', cli: 'Unattended commands from cloud sessions on this computer' },
    { key: 'crossSessionInbound', label: '接收其他会话的消息', type: 'text', storage: 'cloud', cli: 'Messages from your other sessions' },
    { key: 'orgMemoryRead', label: '同步的项目记忆', type: 'text', storage: 'cloud', cli: 'Synced project memory' },
  ] },
];
const CONFIG_ITEMS = Object.fromEntries(CONFIG_GROUPS.flatMap(group => group.items.map(item => [item.key, item])));
const getPath = (object, key) => key.split('.').reduce((value, part) => (value && typeof value === 'object' ? value[part] : undefined), object);
function setPath(object, key, value) {
  const parts = key.split('.'); let node = object;
  for (const part of parts.slice(0, -1)) { if (!node[part] || typeof node[part] !== 'object') node[part] = {}; node = node[part]; }
  if (value === undefined) delete node[parts.at(-1)]; else node[parts.at(-1)] = value;
  if (parts.length > 1 && !Object.keys(node).length) delete object[parts[0]];   // drop an emptied parent object
}
const PANELS = ['memory', 'mcp', 'permissions', 'skills', 'hooks', 'agents', 'status', 'context'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// configDir: Claude Code's config directory ($CLAUDE_CONFIG_DIR, else ~/.claude). With CLAUDE_CONFIG_DIR the
// global config is <configDir>/.claude.json, otherwise ~/.claude.json — the same rule Claude Code uses.
export function createClaudeService({ claudePath = '/usr/local/bin/claude', homeDir = os.homedir(), configDir, globalConfigFile: globalFile, workDir, root = '/workspace', spawnImpl = nodeSpawn,
  usageTtlMs = 60_000, minRefreshMs = 10_000, timeoutMs = 20_000 } = {}) {
  const claudeDir = configDir || path.join(homeDir, '.claude');
  const settingsFile = path.join(claudeDir, 'settings.json');
  const globalConfigFile = globalFile || (configDir ? path.join(configDir, '.claude.json') : path.join(homeDir, '.claude.json'));
  let queue = Promise.resolve();
  let usageCache = null; let usageInflight = null;
  let catalog = null;   // models / output styles from the last initialize

  // One short-lived Claude Code process per job; jobs run one after another.
  function job(fn, { model, cwd } = {}) { return serial(() => withProcess(fn, model, cwd)); }
  // Every step (process jobs and settings-file writes) runs one after another: no lost updates.
  function serial(fn) {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  }
  async function withProcess(fn, model, cwdOverride) {
    const cwd = cwdOverride || workDir || path.join(os.tmpdir(), 'cw-claude-service');
    await fsp.mkdir(cwd, { recursive: true, mode: 0o700 });
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio', '--no-session-persistence'];
    if (model && model !== 'default') args.push('--model', model);
    let child;
    try { child = spawnImpl(claudePath, args, { cwd, env: { ...process.env, LANG: process.env.LANG || 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { throw new ServiceError(503, reason(error), 'spawn_failed'); }
    const waiters = new Map(); let stderr = ''; let exited = null;
    const exit = new Promise(resolve => {
      child.on('error', error => { exited = reason(error); for (const w of waiters.values()) w.reject(new ServiceError(503, exited, 'spawn_failed')); waiters.clear(); resolve(); });
      child.on('exit', code => { exited = exited || `Claude Code 已退出（${code}）${stderr.trim() ? '：' + stderr.trim().split('\n').pop().slice(0, 200) : ''}`; for (const w of waiters.values()) w.reject(new ServiceError(503, exited, 'exited')); waiters.clear(); resolve(); });
    });
    child.stdin?.on('error', () => {}); child.stdout?.on('error', () => {});
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    if (child.stdout) readline.createInterface({ input: child.stdout }).on('line', line => {
      let message; try { message = JSON.parse(line); } catch { return; }
      if (message.type !== 'control_response') return;
      const waiter = waiters.get(message.response?.request_id); if (!waiter) return;
      waiters.delete(message.response.request_id);
      if (message.response.subtype === 'success') waiter.resolve(message.response.response || {});
      else waiter.reject(new ServiceError(409, `Claude Code 拒绝了这个操作：${message.response.error || '未说明原因'}`, 'rejected'));
    });
    const control = (subtype, payload = {}) => new Promise((resolve, reject) => {
      if (exited) return reject(new ServiceError(503, exited, 'exited'));
      const id = crypto.randomUUID();
      const timer = setTimeout(() => { waiters.delete(id); reject(new ServiceError(504, `Claude Code 在 ${timeoutMs / 1000} 秒内没有回应（${subtype}）。`, 'timeout')); }, timeoutMs);
      waiters.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      try { child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype, ...payload } }) + '\n'); }
      catch (error) { clearTimeout(timer); waiters.delete(id); reject(new ServiceError(503, reason(error), 'exited')); }
    });
    try {
      const init = await control('initialize');
      catalog = {
        models: (init.models || []).map(({ value, displayName, description }) => ({ value, displayName, description })),
        outputStyles: Array.isArray(init.available_output_styles) ? init.available_output_styles.map(String) : ['default'],
        version: init.claude_code_version || '', subscriptionType: init.account?.subscriptionType || '',
        agents: (init.agents || []).map(({ name, description }) => ({ name, description: String(description || '').slice(0, 400) })),
      };
      return await fn(control, init);
    } finally {
      try { child.stdin?.end(); } catch { /* closed */ }
      await Promise.race([exit, sleep(3000)]);
      if (!exited) { try { child.kill('SIGTERM'); } catch { /* gone */ } await Promise.race([exit, sleep(2000)]); }
      if (!exited) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }
  }
  function reason(error) {
    if (error?.code === 'ENOENT') return `找不到 Claude Code 可执行文件（${claudePath}）。`;
    if (error?.code === 'EACCES') return `没有权限运行 Claude Code（${claudePath}）。`;
    return `无法运行 Claude Code：${error?.message || error}`;
  }

  /* ───────── usage ───────── */
  const pick = (object, keys) => Object.fromEntries(keys.filter(key => object?.[key] !== undefined).map(key => [key, object[key]]));
  const limitFields = ['utilization', 'resets_at', 'locked_reason'];
  // Only the documented, user-facing fields are passed on (no account e-mail, organisation or internal flags).
  function sanitizeUsage(raw, init) {
    const limits = raw.rate_limits || {};
    return {
      fetchedAt: Date.now(),
      subscriptionType: raw.subscription_type || '',
      subscriptionLabel: init?.account?.subscriptionType || '',
      available: raw.rate_limits_available !== false,
      fiveHour: limits.five_hour ? pick(limits.five_hour, limitFields) : null,
      sevenDay: limits.seven_day ? pick(limits.seven_day, limitFields) : null,
      limits: (limits.limits || []).map(item => ({ kind: item.kind, group: item.group, percent: item.percent, severity: item.severity, resetsAt: item.resets_at,
        isActive: Boolean(item.is_active), scope: item.scope?.model?.display_name ? { model: item.scope.model.display_name } : null })),
      modelScoped: (limits.model_scoped || []).map(item => ({ name: item.display_name, utilization: item.utilization, resetsAt: item.resets_at })),
      extraUsage: limits.extra_usage ? { enabled: Boolean(limits.extra_usage.is_enabled), utilization: limits.extra_usage.utilization ?? null,
        usedCredits: limits.extra_usage.used_credits ?? null, monthlyLimit: limits.extra_usage.monthly_limit ?? null, currency: limits.extra_usage.currency ?? null,
        spendLimitReached: Boolean(limits.extra_usage.spend_limit_reached) } : null,
      breakdown: limits.seven_day_breakdown ? { asOf: limits.seven_day_breakdown.as_of, rows: (limits.seven_day_breakdown.rows || []).map(row => pick(row, ['key', 'display_name', 'percent'])) } : null,
      behaviors: Object.fromEntries(['day', 'week'].filter(period => raw.behaviors?.[period]).map(period => {
        const value = raw.behaviors[period];
        return [period, { requests: value.request_count ?? null, sessions: value.session_count ?? null,
          recommendations: (value.recommendations || []).map(item => pick(item, ['key', 'pct', 'title', 'detail'])) }];
      })),
    };
  }
  async function usage({ refresh = false } = {}) {
    const age = usageCache ? Date.now() - usageCache.fetchedAt : Infinity;
    if (usageCache && (age < (refresh ? minRefreshMs : usageTtlMs))) return { ...usageCache, cached: true };
    if (!usageInflight) usageInflight = job(async (control, init) => sanitizeUsage(await control('get_usage'), init))
      .then(value => { usageCache = value; return value; })
      .finally(() => { usageInflight = null; });
    return { ...(await usageInflight), cached: false };
  }

  /* ───────── settings ───────── */
  async function readJson(file, { strict }) {
    try { const text = await fsp.readFile(file, 'utf8'); return text.trim() ? JSON.parse(text) : {}; }
    catch (error) {
      if (error.code === 'ENOENT') return {};
      if (error instanceof SyntaxError) { if (strict) throw new ServiceError(409, 'Claude Code 的 settings.json 不是有效的 JSON，网页不会覆盖它。请先在终端里修正。', 'bad_settings_file'); return {}; }
      throw error;
    }
  }
  const readSettingsFile = () => readJson(settingsFile, { strict: true });
  // ~/.claude.json also holds the login: read only, and only the keys named in CONFIG_GROUPS.
  async function readGlobalConfig() {
    const data = await readJson(globalConfigFile, { strict: false });
    return Object.fromEntries(Object.values(CONFIG_ITEMS).filter(item => item.storage === 'global').map(item => [item.key, data[item.key]]));
  }
  // Where a value comes from. Claude Code's precedence, lowest first; an unknown source ranks highest.
  const SOURCE_ORDER = ['userSettings', 'projectSettings', 'localSettings', 'flagSettings', 'policySettings'];
  const SOURCE_LABELS = { userSettings: '你的用户设置', projectSettings: '项目设置（.claude/settings.json）', localSettings: '项目本地设置（.claude/settings.local.json）',
    flagSettings: '启动参数', policySettings: '管理策略' };
  const rank = source => { const index = SOURCE_ORDER.indexOf(source); return index < 0 ? SOURCE_ORDER.length : index; };
  // The highest-precedence source that defines any of the paths (both layers may define the same key).
  function sourceOf(sources, paths) {
    let best = null;
    for (const item of sources || []) if (paths.some(key => getPath(item.settings, key) !== undefined) && (best === null || rank(item.source) >= rank(best))) best = item.source;
    return best;
  }
  // Full model id for a model setting ('opus' → 'claude-opus-5-5'), from Claude Code's own model list.
  // `same`: the applied model when this is also the model in force. Unknown → null (top-level effortLevel only).
  function resolveModel(value, models, same) {
    const entry = (models || []).find(item => item.value === value);
    if (entry?.resolvedModel) return entry.resolvedModel;
    if (same) return same;
    return /^claude-[\w.-]+$/.test(value) ? value : null;
  }
  const scopeOf = scope => ({ directory: scope?.directory ?? '', path: '/workspace' + (scope?.directory ? '/' + scope.directory : '') });
  // Two things, kept apart: the user default saved in settings.json, and the value in effect in the chosen
  // project (read by a Claude Code started in that project, so project and local settings count).
  function shape(reported, models, scope) {
    const effective = reported.effective || {};
    const applied = reported.applied || {};
    const sources = reported.sources || [];
    const user = sources.find(item => item.source === 'userSettings')?.settings || {};
    const modelList = (models || catalog?.models || []).map(({ value, displayName, description, resolvedModel, supportedEffortLevels }) => ({ value, displayName, description, resolvedModel,
      effortLevels: Array.isArray(supportedEffortLevels) ? supportedEffortLevels.filter(level => SESSION_EFFORT_LEVELS.includes(level)) : SESSION_EFFORT_LEVELS }));
    if (models) catalog = { ...(catalog || {}), models: modelList };
    // Two models, kept apart (v1.4.2 review R3-B): the one in force in the chosen folder (Claude Code's
    // applied.model, which a project may override) and the user's own default model. Each one's effort is
    // read under its own modelSettings key.
    const resolved = applied.model || null;
    const userModel = typeof user.model === 'string' && user.model ? user.model : 'default';
    const effectiveModel = typeof effective.model === 'string' && effective.model ? effective.model : 'default';
    const userResolved = resolveModel(userModel, modelList, effectiveModel === userModel ? resolved : null);
    const paths = { model: ['model'], effortLevel: ['effortLevel', ...(resolved ? [`modelSettings.${resolved}.effortLevel`] : [])], defaultMode: ['permissions.defaultMode'],
      language: ['language'], alwaysThinkingEnabled: ['alwaysThinkingEnabled'], outputStyle: ['outputStyle'] };
    const from = Object.fromEntries(Object.entries(paths).map(([key, list]) => [key, sourceOf(sources, list)]));
    const overridden = Object.keys(from).filter(key => from[key] && from[key] !== 'userSettings');
    const overriddenBy = Object.fromEntries(overridden.map(key => [key, SOURCE_LABELS[from[key]] || from[key]]));
    // The effort in force follows the folder's model: when another source picked that model, say so.
    if (effectiveModel !== userModel && from.model && from.model !== 'userSettings' && !overriddenBy.effortLevel) {
      overridden.push('effortLevel'); overriddenBy.effortLevel = `${SOURCE_LABELS[from.model] || from.model}选择的模型 ${effectiveModel}`;
    }
    return {
      scope: scopeOf(scope),
      values: {
        model: typeof effective.model === 'string' ? effective.model : 'default',
        effortLevel: applied.effort || null,
        defaultMode: effective.permissions?.defaultMode || 'default',
        language: typeof effective.language === 'string' ? effective.language : '',
        alwaysThinkingEnabled: effective.alwaysThinkingEnabled === true,
        outputStyle: typeof effective.outputStyle === 'string' ? effective.outputStyle : 'default',
      },
      userValues: {
        model: typeof user.model === 'string' ? user.model : 'default',
        effortLevel: (userResolved && getPath(user, `modelSettings.${userResolved}.effortLevel`)) || user.effortLevel || null,
        defaultMode: user.permissions?.defaultMode || 'default',
        language: typeof user.language === 'string' ? user.language : '',
        alwaysThinkingEnabled: user.alwaysThinkingEnabled === true,
        outputStyle: typeof user.outputStyle === 'string' ? user.outputStyle : 'default',
      },
      sourceOf: from,
      overridden,
      overriddenBy,
      resolvedModel: resolved,
      userResolvedModel: userResolved,
      models: { user: { value: userModel, resolved: userResolved }, effective: { value: effectiveModel, resolved, source: from.model || null } },
      sources: sources.map(item => item.source),
      options: { models: modelList, outputStyles: catalog?.outputStyles || ['default'], permissionModes: PERMISSION_MODES, effortLevels: EFFORT_LEVELS, sessionEffortLevels: SESSION_EFFORT_LEVELS },
      about: { claudeVersion: catalog?.version || '', subscription: catalog?.subscriptionType || '' },
    };
  }
  async function settings(scope) {
    return job(async control => {
      const reported = await control('get_settings');
      const models = await control('list_models').then(response => response.models).catch(() => null);
      return shape(reported, models, scope);
    }, { cwd: scope?.cwd || root });
  }
  // Every /config option: the value in effect in the chosen project, the saved user value and the source.
  async function config(scope) {
    const [reported, global] = await Promise.all([job(control => control('get_settings'), { cwd: scope?.cwd || root }), readGlobalConfig()]);
    const effective = reported.effective || {};
    const sources = reported.sources || [];
    const user = sources.find(item => item.source === 'userSettings')?.settings || {};
    return {
      scope: scopeOf(scope),
      groups: CONFIG_GROUPS.map(group => ({ id: group.id, label: group.label, note: group.note || '', items: group.items.map(item => {
        const raw = item.storage === 'user' ? getPath(effective, item.key) : item.storage === 'global' ? global[item.key] : undefined;
        const source = item.storage === 'user' ? sourceOf(sources, [item.key]) : null;
        const userRaw = item.storage === 'user' ? getPath(user, item.key) : undefined;
        return { key: item.key, label: item.label, description: item.description || '', note: item.note || '', type: item.type, options: item.options || null,
          storage: item.storage, cli: item.cli, writable: item.storage === 'user',
          value: raw === undefined ? (item.default ?? null) : raw, isDefault: raw === undefined,
          userValue: item.storage === 'user' ? (userRaw === undefined ? (item.default ?? null) : userRaw) : null,
          source, overridden: Boolean(source && source !== 'userSettings'), overriddenBy: source && source !== 'userSettings' ? (SOURCE_LABELS[source] || source) : null };
      }) })),
    };
  }

  const bad = message => new ServiceError(400, message, 'invalid');
  const editable = {
    model: value => { if (typeof value !== 'string' || !/^[\w.\-[\]:]{1,64}$/.test(value)) throw bad('模型名称无效。'); if (catalog?.models?.length && !catalog.models.some(item => item.value === value)) throw bad('当前环境不支持这个模型。'); return value; },
    defaultMode: value => { if (!PERMISSION_MODES.includes(value)) throw bad('不允许的权限模式（网页不提供“跳过所有权限确认”）。'); return value; },
    language: value => { if (typeof value !== 'string' || value.length > 40 || /[\n\r]/.test(value)) throw bad('回复语言最多 40 个字符。'); return value.trim(); },
    alwaysThinkingEnabled: value => { if (typeof value !== 'boolean') throw bad('请选择开或关。'); return value; },
    outputStyle: value => { if (typeof value !== 'string' || (catalog?.outputStyles && !catalog.outputStyles.includes(value))) throw bad('当前环境没有这个输出风格。'); return value; },
    effortLevel: value => { if (!EFFORT_LEVELS.includes(value)) throw bad(value === 'max' ? 'max 只能用于单个对话，不能保存为默认值（Claude Code 的规定）。请在对话的模型菜单里选择。' : '不支持的思考强度。'); return value; },
  };
  for (const item of Object.values(CONFIG_ITEMS)) {
    if (item.storage !== 'user') continue;
    editable[item.key] = value => {
      if (item.type === 'boolean' && typeof value !== 'boolean') throw bad('请选择开或关。');
      if (item.type === 'enum' && !item.options.includes(value)) throw bad('不支持的选项。');
      return value;
    };
  }
  // The file value for a key: undefined removes it (value equal to the default, or “不指定”).
  function fileValue(key, clean) {
    const item = CONFIG_ITEMS[key];
    if (item) return item.default !== null && clean === item.default ? undefined : clean;
    if ((key === 'model' || key === 'outputStyle' || key === 'defaultMode') && clean === 'default') return undefined;
    if (key === 'language' && !clean) return undefined;
    if (key === 'alwaysThinkingEnabled' && clean === false) return undefined;
    return clean;
  }
  async function update(key, value, scope) {
    if (CONFIG_ITEMS[key] && CONFIG_ITEMS[key].storage !== 'user') throw new ServiceError(400, `“${CONFIG_ITEMS[key].label}”保存在 ~/.claude.json（也存着登录信息），网页不直接修改，请在终端的 /config 里改。`, 'not_editable');
    if (!Object.hasOwn(editable, key)) throw new ServiceError(400, '这个设置不能在网页上修改。', 'not_editable');
    if (!catalog) await settings(scope);   // options (models, output styles) come from the CLI itself
    const clean = editable[key](value);
    if (key === 'effortLevel') {
      // Claude Code's own writer: saved for the user's default model under modelSettings, as /effort does
      // (the user's model, not a project's override of it).
      const current = await settings(scope);
      await job(async control => { await control('update_settings', { source: 'userSettings', settings: { effortLevel: clean } }); }, { model: current.userValues.model });
    } else await serial(async () => {
      const data = await readSettingsFile();
      setPath(data, key === 'defaultMode' ? 'permissions.defaultMode' : key, fileValue(key, clean));
      await fsp.mkdir(path.dirname(settingsFile), { recursive: true });
      const temp = `${settingsFile}.web-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
      await fsp.writeFile(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      await fsp.rename(temp, settingsFile);
    });
    // Confirmation comes from a fresh Claude Code started in the chosen project, not from what was written:
    // `saved` = the user default now reads back as requested; `effective` = the value in force in that project.
    if (CONFIG_ITEMS[key]) {
      const confirmed = await config(scope);
      const item = confirmed.groups.flatMap(group => group.items).find(entry => entry.key === key);
      const saved = item.userValue === clean;
      return { config: confirmed, item, requested: { key, value: clean }, saved, applied: saved, effective: item.value, effectiveMatches: item.value === clean, overriddenBy: item.overriddenBy };
    }
    const confirmed = await settings(scope);
    const saved = sameValue(confirmed.userValues[key], clean);
    return { ...confirmed, requested: { key, value: clean }, saved, applied: saved, effective: confirmed.values[key],
      effectiveMatches: sameValue(confirmed.values[key], clean), overriddenBy: confirmed.overriddenBy[key] || null };
  }
  const sameValue = (actual, wanted) => actual === wanted || (wanted === '' && actual === '') || (wanted === 'default' && (actual === 'default' || actual === undefined));

  /* ───────── panels: what the terminal's /memory, /mcp, /permissions … dialogs show ───────── */
  // Shown with ~ and /workspace instead of real paths; never e-mail, organisation, socket or session ids.
  // Credential-like keys only (token counts such as totalTokens stay).
  const SENSITIVE_KEY = /email|organi[sz]ation|(access|refresh|auth|oauth|bearer|session)_?token|^token$|api_?key|secret|password|peer|socket/i;
  function clean(value, depth = 0) {
    if (depth > 6) return null;
    if (typeof value === 'string') return value.split(homeDir).join('~').split(root).join('/workspace').slice(0, 2000);
    if (Array.isArray(value)) return value.slice(0, 200).map(item => clean(item, depth + 1));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !SENSITIVE_KEY.test(key)).map(([key, item]) => [key, clean(item, depth + 1)]));
    return value;
  }
  async function panel(name) {
    if (!PANELS.includes(name)) throw new ServiceError(404, '没有这个面板。', 'no_panel');
    return job(async (control, init) => {
      switch (name) {
        case 'memory': return { panel: name, ...clean(await control('get_memory_dialog')) };
        case 'mcp': return { panel: name, servers: clean((await control('mcp_status')).mcpServers || []) };
        case 'permissions': { const state = (await control('list_permission_rules')).state || {}; return { panel: name, rules: clean(state.rules || []), directories: clean(state.workspaceDirectories || []), managedOnly: Boolean(state.managedOnly) }; }
        case 'skills': return { panel: name, skills: clean((await control('get_skills_dialog')).skills || []) };
        case 'hooks': { const hooks = await control('get_hooks_listing'); return { panel: name, hooks: clean(hooks.hooks || []), events: clean(hooks.events || []), catalog: clean(hooks.eventCatalog || []) }; }
        case 'agents': return { panel: name, agents: clean((init.agents || []).map(({ name: agent, description }) => ({ name: agent, description }))) };
        case 'status': {
          const hidden = /^(Email|Organization|Peer address|Session ID|Session kind|cwd)$/i;
          return { panel: name, sections: clean(((await control('get_status')).sections || []).map(section => ({ title: section.title, rows: (section.rows || []).filter(row => !hidden.test(row.label)) }))) };
        }
        case 'context': return { panel: name, scope: 'baseline', ...clean(await control('get_context_usage', { detail: 'summary' })) };
        default: return null;
      }
    }, { cwd: root });
  }

  return { usage, settings, config, update, panel, get settingsFile() { return settingsFile; } };
}
