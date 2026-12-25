'use strict';
/* Settings and plan usage, laid out like the Claude desktop app's Settings window.
   - 用量: plan usage limits from Claude Code itself (GET /api/claude/usage → control request get_usage).
   - Claude Code: model / effort / permission mode / language / thinking / output style, read and written
     through the backend (GET/PUT /api/claude/settings); the page shows only what Claude Code reports back.
   - 通用: preferences of this web page, stored per account in this browser.
   app.js globals (api, toast, element, icon, accountStore, currentAccount, state, terminal, fit, greeting)
   are used at call time. */
const SettingsUI = (() => {
  const q = selector => document.querySelector(selector);
  const h = (tag, className, text) => element(tag, className, text);
  const PERMISSION_LABELS = { default: '每次询问', acceptEdits: '自动接受编辑', plan: '只做规划', auto: '自动判断', dontAsk: '不询问' };
  const EFFORT_LABELS = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大' };
  const ENUM_LABELS = { auto: '自动', alwaysAsk: '总是询问', disabled: '关闭', never: '从不', default: '默认', '60s': '60 秒', '5m': '5 分钟', '10m': '10 分钟',
    fresh: '最新远端（fresh）', head: '当前提交（head）', notify: '通知我', quiet: '不打扰', off: '关闭', '12-hour': '12 小时制', '24-hour': '24 小时制', '24-hour-utc': '24 小时制（UTC）',
    transcript: '完整记录', chat: '对话' };
  // Windows for the terminal's dialog commands (data comes from Claude Code's own dialog requests).
  const PANELS = {
    context: { title: '上下文', command: '/context', description: '当前对话占用的上下文，按类别列出。', glyph: 'gauge' },
    memory: { title: '记忆', command: '/memory', description: 'CLAUDE.md 指令文件和自动记忆。', glyph: 'book' },
    mcp: { title: 'MCP 服务器', command: '/mcp', description: '已配置的 MCP 服务器及其状态。', glyph: 'server' },
    permissions: { title: '权限规则', command: '/permissions', description: '允许、询问、拒绝的规则及其来源。', glyph: 'shield' },
    skills: { title: '技能', command: '/skills', description: '可用的技能、来源和占用。', glyph: 'book' },
    hooks: { title: 'Hooks', command: '/hooks', description: '已配置的钩子和可用事件。', glyph: 'tool' },
    agents: { title: '子代理', command: '/agents', description: '可以调用的子代理。', glyph: 'bot' },
    status: { title: '状态', command: '/status', description: '版本、登录方式、模型和设置来源。', glyph: 'info' },
    cost: { title: '费用', command: '/cost', description: '当前对话的用时、改动和 token 用量。', glyph: 'gauge' },
  };
  // Commands that need Claude Code's own terminal UI: opened in a native terminal with the command typed in.
  const TERMINAL_COMMANDS = [
    { command: '/config', description: '完整的 /config 面板，包括保存在 ~/.claude.json 的选项。' },
    { command: '/plugin', description: '安装、启用和管理插件。' },
    { command: '/doctor', description: '检查 Claude Code 的安装和配置。' },
    { command: '/theme', description: '终端主题。' },
  ];
  const STYLE_LABELS = { default: '默认', Proactive: '主动（Proactive）', Concise: '简洁（Concise）', Explanatory: '讲解（Explanatory）', Learning: '学习（Learning）' };
  const RECOMMENDATION_LABELS = { cron: '停止不再需要的会话（有的已运行 8 小时以上）', long_context: '切换任务时开始新的对话（/clear）' };
  const PREF_DEFAULTS = { displayName: '', chatFont: 'serif', sendKey: 'enter' };
  const blankState = () => ({ tab: 'general', usage: null, usageError: '', usageLoading: false, settings: null, settingsError: '', saving: null,
    config: null, configError: '', panel: null, panelSeq: 0, settingsSeq: 0, configSeq: 0, scope: null, scopes: null });
  const ui = { ...blankState(), epoch: 0, pollTimer: 0, refreshTimer: 0 };
  // Lifecycle token: every async step captures one and changes nothing (state, page, new-conversation
  // defaults) unless the same account is still logged in under the same start(): stop()/start() bump the
  // epoch, so a reply for an earlier login — or another account — is dropped on success, failure and finally.
  const token = () => ({ epoch: ui.epoch, account: currentAccount });
  const live = held => held.epoch === ui.epoch && held.account === currentAccount && state.authenticated === true;
  // Folder whose project settings are shown (设置 → 模型与思考 / 配置): chosen, else the open conversation's.
  const scopeDir = () => ui.scope ?? (typeof ChatUI !== 'undefined' ? ChatUI.session?.directory || '' : '');
  const withDirectory = (url, directory) => url + '?directory=' + encodeURIComponent(directory || '');

  /* ───────── web-page preferences (per account, this browser only) ───────── */
  function pref(name) { const stored = accountStore.get('prefs', {}) || {}; return stored[name] ?? PREF_DEFAULTS[name]; }
  function setPref(name, value) { const stored = accountStore.get('prefs', {}) || {}; stored[name] = value; accountStore.set('prefs', stored); applyPrefs(); }
  function applyPrefs() {
    document.body.dataset.chatFont = pref('chatFont');
    const name = pref('displayName');
    const greetingNode = q('#welcome-greeting');
    if (greetingNode && !document.querySelector('#chat-panel:not(.hidden)')) greetingNode.textContent = `${greeting()}，${name || currentAccount || 'account'}`;
    window.dispatchEvent(new CustomEvent('prefs-changed'));
  }

  /* ───────── dialog ───────── */
  function open(tab = ui.tab) {
    const dialog = q('#settings-dialog');
    if (!dialog.open) { ui.scopes = null; dialog.showModal(); }   // folders are listed afresh each time
    select(tab);
  }
  function select(tab) {
    ui.tab = tab;
    for (const button of document.querySelectorAll('[data-settings-tab]')) {
      const selected = button.dataset.settingsTab === tab;
      button.classList.toggle('selected', selected); button.setAttribute('aria-current', selected ? 'page' : 'false');
    }
    for (const panel of document.querySelectorAll('[data-settings-panel]')) panel.hidden = panel.dataset.settingsPanel !== tab;
    if (tab === 'general') renderGeneral();
    if (tab === 'usage') { renderUsage(); loadUsage(false); }
    if (tab === 'claude') { renderClaude(); loadSettings(); }
    if (tab === 'about') { renderAbout(); if (!ui.settings) { const held = token(); loadSettings().then(() => { if (live(held) && ui.tab === 'about') renderAbout(); }); } }
    if (tab === 'config') { renderConfig(); loadConfig(); }
    if (tab === 'panels') renderPanels();
    if (tab === 'nas') NasUI.renderSettings(panel('nas'), { heading, row });
  }
  const panel = name => q(`[data-settings-panel="${name}"]`);
  const heading = (title, note) => { const box = h('header', 'settings-heading'); box.append(h('h3', '', title)); if (note) box.append(h('p', '', note)); return box; };
  function row(label, description, control) {
    const item = h('div', 'settings-row');
    const text = h('div', 'settings-row-text'); text.append(h('strong', '', label)); if (description) text.append(h('small', '', description));
    item.append(text, control); return item;
  }
  function selectControl(options, value, onChange) {
    const select = h('select');
    for (const option of options) { const node = h('option', '', option.label); node.value = option.value; select.append(node); }
    select.value = value; select.addEventListener('change', () => onChange(select.value, select));
    return select;
  }
  function toggleControl(value, onChange, label) {
    const button = h('button', 'switch'); button.type = 'button'; button.setAttribute('role', 'switch'); button.setAttribute('aria-checked', String(value)); button.setAttribute('aria-label', label);
    button.append(h('span', 'switch-knob'));
    button.addEventListener('click', () => onChange(button.getAttribute('aria-checked') !== 'true', button));
    return button;
  }

  /* ───────── 通用 ───────── */
  function renderGeneral() {
    const root = panel('general'); root.replaceChildren();
    root.append(heading('通用', '这些是网页工作台自己的偏好，只保存在这台浏览器里，按账号分开。'));
    const name = h('input'); name.value = pref('displayName'); name.placeholder = currentAccount || 'account'; name.maxLength = 40; name.setAttribute('aria-label', 'Claude 怎么称呼你');
    name.addEventListener('change', () => { setPref('displayName', name.value.trim()); toast('已保存。'); });
    root.append(row('Claude 怎么称呼你', '显示在欢迎语里。', name));
    root.append(row('聊天字体', 'Claude 回复的字体。', selectControl([{ value: 'serif', label: '默认（衬线）' }, { value: 'sans', label: '无衬线' }, { value: 'system', label: '系统字体' }], pref('chatFont'), value => setPref('chatFont', value))));
    root.append(row('发送消息', '对话输入框的快捷键。', selectControl([{ value: 'enter', label: 'Enter 发送，Shift + Enter 换行' }, { value: 'mod-enter', label: 'Ctrl / ⌘ + Enter 发送，Enter 换行' }], pref('sendKey'), value => setPref('sendKey', value))));
    const size = h('input'); size.type = 'number'; size.min = 10; size.max = 24; size.value = state.fontSize; size.setAttribute('aria-label', '终端字号');
    size.addEventListener('change', () => {
      const value = Math.max(10, Math.min(24, Number(size.value) || 14)); size.value = value;
      state.fontSize = value; localStorage.setItem('cw-font', value); if (terminal) { terminal.options.fontSize = value; fit(); }
    });
    root.append(row('终端字号', '原生终端的字号（10–24）。', size));
  }

  /* ───────── 用量 ───────── */
  async function loadUsage(refresh) {
    if (ui.usageLoading || !state.authenticated) return;
    const held = token();
    ui.usageLoading = true; if (ui.tab === 'usage') renderUsage();
    let data = null; let failure = null;
    try { data = await api('/api/claude/usage' + (refresh ? '?refresh=1' : '')); }
    catch (error) { failure = error; }
    if (!live(held)) return;   // logged out / other account / logged in again: its own loads are running
    if (failure) ui.usageError = failure.status === 404 ? '当前后端还没有用量接口，需要先部署 v1.4 的后端。' : failure.message;
    else { ui.usage = data; ui.usageError = ''; }
    ui.usageLoading = false; renderUsage(); renderUsageButton();
  }
  const pct = value => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  const severityOf = (percent, severity) => severity && severity !== 'normal' ? severity : percent >= 90 ? 'critical' : percent >= 75 ? 'warning' : 'normal';
  function resetText(iso, short = false) {
    if (!iso) return '';
    const at = new Date(iso); const ms = at - Date.now();
    if (!Number.isFinite(ms)) return '';
    if (ms <= 0) return '即将重置';
    const hours = Math.floor(ms / 3600_000); const minutes = Math.round((ms % 3600_000) / 60_000);
    if (hours < 24) return short ? `${hours ? hours + ' 小时 ' : ''}${minutes} 分钟后重置` : `${hours ? hours + ' 小时 ' : ''}${minutes} 分钟后重置`;
    return `${at.getMonth() + 1} 月 ${at.getDate()} 日 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')} 重置`;
  }
  function meter(label, percent, resetsAt, severity, extra) {
    const value = pct(percent); const level = severityOf(value, severity);
    const box = h('div', 'usage-meter'); box.dataset.severity = level;
    const top = h('div', 'usage-meter-top'); top.append(h('strong', '', label), h('span', 'usage-meter-value', `已用 ${value}%`));
    const bar = h('div', 'usage-bar'); bar.setAttribute('role', 'meter'); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100'); bar.setAttribute('aria-valuenow', String(value)); bar.setAttribute('aria-label', label);
    const fill = h('span', 'usage-bar-fill'); fill.style.width = value + '%'; bar.append(fill);
    const bottom = h('small', '', [resetText(resetsAt), extra].filter(Boolean).join(' · '));
    box.append(top, bar, bottom); return box;
  }
  function renderUsage() {
    const root = panel('usage'); if (!root) return; root.replaceChildren();
    const data = ui.usage;
    const plan = data?.subscriptionLabel || (data?.subscriptionType ? 'Claude ' + data.subscriptionType[0].toUpperCase() + data.subscriptionType.slice(1) : '');
    const head = heading('计划用量限额', plan ? `当前订阅：${plan}。和终端里 /usage 的数据相同，由 Claude Code 提供。` : '和终端里 /usage 的数据相同，由 Claude Code 提供。');
    if (data?.simulated) head.prepend(h('span', 'settings-badge simulated', '演示数据'));
    root.append(head);
    if (ui.usageError && !data) { root.append(h('div', 'settings-error', '读取用量失败：' + ui.usageError)); root.append(refreshLine()); return; }
    if (!data) { root.append(h('p', 'settings-loading', ui.usageLoading ? '正在向 Claude Code 读取用量…' : '')); return; }
    if (!data.available) root.append(h('div', 'settings-error', '当前账号没有提供用量限额信息。'));
    const session = data.limits.find(item => item.kind === 'session');
    const weekly = data.limits.find(item => item.kind === 'weekly_all');
    const scoped = data.limits.filter(item => item.kind === 'weekly_scoped');
    const sessionBox = h('section', 'usage-group'); sessionBox.append(h('h4', '', '当前时段'));
    sessionBox.append(meter('本时段（5 小时）', session?.percent ?? data.fiveHour?.utilization, session?.resetsAt ?? data.fiveHour?.resets_at, session?.severity));
    root.append(sessionBox);
    const weekBox = h('section', 'usage-group'); weekBox.append(h('h4', '', '每周限额'));
    weekBox.append(meter('所有模型', weekly?.percent ?? data.sevenDay?.utilization, weekly?.resetsAt ?? data.sevenDay?.resets_at, weekly?.severity));
    for (const item of scoped) weekBox.append(meter(item.scope?.model || '指定模型', item.percent, item.resetsAt, item.severity));
    root.append(weekBox);
    if (data.extraUsage) {
      const extra = h('section', 'usage-group'); extra.append(h('h4', '', '额外用量'));
      extra.append(h('p', 'usage-note', data.extraUsage.enabled
        ? `已开启${data.extraUsage.utilization !== null ? ` · 本月已用 ${pct(data.extraUsage.utilization)}%` : ''}${data.extraUsage.spendLimitReached ? ' · 已达到消费上限' : ''}`
        : '未开启。达到计划限额后需要等待重置；额外用量在 claude.ai 的账号设置里管理。'));
      root.append(extra);
    }
    if (data.breakdown?.rows?.length) {
      const box = h('section', 'usage-group'); box.append(h('h4', '', '近 7 天用量来源'));
      const list = h('div', 'usage-breakdown');
      for (const item of data.breakdown.rows) {
        const line = h('div', 'usage-breakdown-row'); const bar = h('span', 'usage-bar usage-bar-thin'); const fill = h('span', 'usage-bar-fill'); fill.style.width = pct(item.percent) + '%'; bar.append(fill);
        line.append(h('span', '', item.display_name || item.key), bar, h('small', '', pct(item.percent) + '%')); list.append(line);
      }
      box.append(list); root.append(box);
    }
    const behavior = data.behaviors?.week || data.behaviors?.day;
    if (behavior?.recommendations?.length) {
      const box = h('section', 'usage-group'); box.append(h('h4', '', '哪些在消耗用量'));
      box.append(h('p', 'usage-note', `近 7 天 · ${behavior.requests ?? '—'} 次请求 · ${behavior.sessions ?? '—'} 个会话（仅本机，比例可能重叠）`));
      const list = h('ul', 'usage-tips');
      for (const item of behavior.recommendations) { const li = h('li'); li.append(h('strong', '', `${pct(item.pct)}%`), h('span', '', RECOMMENDATION_LABELS[item.key] || [item.title, item.detail].filter(Boolean).join(' · '))); list.append(li); }
      box.append(list); root.append(box);
    }
    root.append(refreshLine());
  }
  function refreshLine() {
    const line = h('div', 'settings-footline');
    const at = ui.usage?.fetchedAt ? new Date(ui.usage.fetchedAt) : null;
    line.append(h('span', '', ui.usageLoading ? '正在刷新…' : at ? `更新于 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}` + (ui.usageError ? ` · 刷新失败：${ui.usageError}` : '') : ''));
    const button = h('button', 'text-button', '刷新'); button.type = 'button'; button.id = 'usage-refresh'; button.disabled = ui.usageLoading;
    button.addEventListener('click', () => loadUsage(true));
    line.append(button); return line;
  }
  function renderUsageButton() {
    const button = q('#usage-button'); if (!button) return;
    const data = ui.usage; const session = data?.limits?.find(item => item.kind === 'session');
    const value = session ? pct(session.percent) : data?.fiveHour ? pct(data.fiveHour.utilization) : null;
    q('#usage-percent').textContent = value === null ? '—' : value + '%';
    q('#usage-ring-value').setAttribute('stroke-dasharray', `${value ?? 0} 100`);
    button.dataset.severity = value === null ? 'none' : severityOf(value, session?.severity);
    button.title = value === null ? (ui.usageError ? '用量暂不可用：' + ui.usageError : '查看用量') : `本时段已用 ${value}% · ${resetText(session?.resetsAt || data.fiveHour?.resets_at, true)}`;
    button.setAttribute('aria-label', button.title);
  }

  /* ───────── Claude Code ───────── */
  // A new conversation's default permission mode is the one in effect in the folder it will start in
  // (Claude Code reads project settings there), and only for the account and login that asked for it.
  const draftProject = () => typeof ChatUI !== 'undefined' ? ChatUI.draftProject || '' : '';
  function applyDraftDefaults(held, data) {
    if (!live(held) || !data?.values || typeof ChatUI === 'undefined') return;
    ChatUI.applyDefaults?.({ permissionMode: data.values.defaultMode, directory: data.scope?.directory || '' });
  }
  async function draftDefaults(directory) {
    if (!state.authenticated) return;
    const held = token();
    let data;
    try { data = await api(withDirectory('/api/claude/settings', directory)); }
    catch { if (live(held) && typeof ChatUI !== 'undefined') ChatUI.applyDefaults?.({ directory, failed: true }); return; }
    applyDraftDefaults(held, data);
  }
  async function loadSettings(directory = scopeDir()) {
    const held = token(); const seq = ++ui.settingsSeq;
    let data = null; let failure = null;
    try { data = await api(withDirectory('/api/claude/settings', directory)); } catch (error) { failure = error; }
    if (!live(held)) return null;
    if (data) applyDraftDefaults(held, data);
    else if (typeof ChatUI !== 'undefined') ChatUI.applyDefaults?.({ directory: directory || '', failed: true });   // ignored unless it is the new conversation's folder
    if (seq !== ui.settingsSeq) return ui.settings;   // a newer read (another folder, a save) replaced this one
    if (failure) ui.settingsError = failure.status === 404 ? '当前后端还没有设置接口，需要先部署 v1.4 的后端。' : failure.message;
    else { ui.settings = data; ui.settingsError = ''; }
    if (ui.tab === 'claude') renderClaude();
    return ui.settings;
  }
  const scopePath = data => data?.scope?.path || '/workspace';
  function shownSetting(key, value, data = ui.settings) {
    if (key === 'model') { const model = data?.options?.models?.find(item => item.value === value); return value === 'default' ? '默认模型' : model?.displayName || value; }
    if (key === 'effortLevel') return value ? EFFORT_LABELS[value] || value : '未设置';
    if (key === 'defaultMode') return PERMISSION_LABELS[value] || value;
    if (key === 'language') return value || '未指定';
    if (key === 'alwaysThinkingEnabled') return value ? '开' : '关';
    if (key === 'outputStyle') return STYLE_LABELS[value] || value;
    return String(value);
  }
  // What a save means, from Claude Code's read-back: `saved` (the user default is now this value) and
  // `effectiveMatches` (it is also what is in force in the chosen folder) are separate answers.
  function saveOutcome(result, shown) {
    const saved = result.saved ?? result.applied;
    const matches = result.effectiveMatches ?? result.applied;
    const where = scopePath(result.config || result);
    if (!saved) return ['没有保存成功：Claude Code 读回的默认值不是这个值。', 'error'];
    if (matches) return [`已保存为你的默认值 · Claude Code 已确认在 ${where} 生效`, 'ok'];
    return [`已保存为你的默认值，但在 ${where} 实际生效的是“${shown(result.effective)}”${result.overriddenBy ? `（来自${result.overriddenBy}）` : ''}。`, 'warn'];
  }
  async function save(key, value) {
    if (ui.saving) return;
    const held = token(); const directory = ui.settings?.scope?.directory ?? scopeDir();
    // One change at a time: every control is disabled until Claude Code has confirmed this one.
    ui.saving = key; ui.settingsSeq++;
    for (const node of panel('claude').querySelectorAll('select, input, button')) node.disabled = true;
    renderClaudeStatus(key, '保存中…');
    let result = null; let failure = null;
    try { result = await api('/api/claude/settings', { method: 'PUT', json: { key, value, directory } }); } catch (error) { failure = error; }
    if (!live(held)) return;
    ui.saving = null;
    if (failure) { renderClaude(); renderClaudeStatus(key, '没有保存：' + failure.message, 'error'); return; }
    ui.settings = result; ui.settingsError = '';
    if (key === 'defaultMode') applyDraftDefaults(held, result);
    renderClaude();
    const [text, kind] = saveOutcome(result, item => shownSetting(key, item, result));
    renderClaudeStatus(key, text, kind);
  }
  function renderClaudeStatus(key, text, kind = '') {
    const node = panel('claude').querySelector(`[data-status-for="${key}"]`); if (!node) return;
    node.textContent = text; node.className = 'settings-status ' + kind;
  }
  function renderClaude() {
    const root = panel('claude'); if (!root) return;
    const data = ui.settings;
    root.replaceChildren(heading('模型与思考', '这里修改的是你的默认值（~/.claude/settings.json，和终端里的 /config、/model、/effort 相同），对新对话和新终端生效；正在进行的对话不受影响。项目里的设置会覆盖默认值，下面按所选文件夹显示实际生效的值。'));
    root.append(scopeRow('claude'));
    if (!data) { root.append(ui.settingsError ? h('div', 'settings-error', '读取设置失败：' + ui.settingsError) : h('p', 'settings-loading', '正在向 Claude Code 读取设置…')); return; }
    // Controls show the saved user default; the value in force in the chosen folder is listed under it.
    const values = { ...data.values, ...(data.userValues || {}) }; const options = data.options;
    const field = (key, label, description, control) => {
      const item = row(label, description, control);
      const status = h('small', 'settings-status'); status.dataset.statusFor = key; item.querySelector('.settings-row-text').append(status);
      effectiveLine(item, key, data);
      root.append(item);
    };
    const models = [{ value: 'default', label: '默认（由 Claude Code 决定）' }, ...options.models.filter(item => item.value !== 'default').map(item => ({ value: item.value, label: item.displayName || item.value }))];
    if (!models.some(item => item.value === values.model)) models.push({ value: values.model, label: values.model });
    // Model and its thinking effort side by side; effort steps are the ones this model supports.
    const pair = h('div', 'model-effort');
    pair.append(selectControl(models, values.model, (value, control) => save('model', value, control)));
    const model = options.models.find(item => item.value === values.model) || options.models.find(item => item.value === 'default');
    const levels = (model?.effortLevels || options.sessionEffortLevels || []);
    pair.append(effortSlider(levels, values.effortLevel || data.values.effortLevel || 'high', value => save('effortLevel', value, pair), { maxSessionOnly: true }));
    const userModelId = 'userResolvedModel' in data ? data.userResolvedModel : data.resolvedModel;   // never the project's model
    field('model', '默认模型与思考强度', `新对话和新终端默认使用。思考强度保存为你的默认模型${userModelId ? `（${userModelId}）` : ''}的默认值，和 /effort 一样；“最大”只能用于单个对话（在对话的模型菜单里选）。`, pair);
    const effortStatus = h('small', 'settings-status'); effortStatus.dataset.statusFor = 'effortLevel'; root.lastElementChild.querySelector('.settings-row-text').append(effortStatus);
    effectiveLine(root.lastElementChild, 'effortLevel', data);
    field('defaultMode', '默认权限模式', '新对话开始时的权限模式；网页不提供“跳过所有权限确认”。', selectControl(options.permissionModes.map(value => ({ value, label: PERMISSION_LABELS[value] || value })), values.defaultMode, (value, control) => save('defaultMode', value, control)));
    const language = h('div', 'settings-inline');
    const input = h('input'); input.value = values.language || ''; input.placeholder = '例如：中文、English；留空表示不指定'; input.maxLength = 40; input.setAttribute('aria-label', '回复语言');
    const apply = h('button', 'secondary small', '保存'); apply.type = 'button';
    apply.addEventListener('click', () => save('language', input.value.trim(), input));
    input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); apply.click(); } });
    language.append(input, apply);
    field('language', '回复语言', 'Claude 回复时使用的语言。', language);
    field('alwaysThinkingEnabled', '始终思考', '默认开启扩展思考。', toggleControl(values.alwaysThinkingEnabled, (value, control) => save('alwaysThinkingEnabled', value, control), '始终思考'));
    field('outputStyle', '输出风格', '回复的风格。', selectControl(options.outputStyles.map(value => ({ value, label: STYLE_LABELS[value] || value })), values.outputStyle, (value, control) => save('outputStyle', value, control)));
  }

  // “在 /workspace/x 生效：…（来自项目设置）” when the folder's value or its source differs from the default.
  function effectiveLine(item, key, data) {
    const user = data.userValues?.[key]; const actual = data.values?.[key];
    const by = data.overriddenBy?.[key];
    // Nothing saved and nothing overriding (e.g. no default effort for this model): Claude Code's own default, not an override.
    if (!data.userValues || (!by && (user === null || user === undefined || JSON.stringify(user) === JSON.stringify(actual ?? null)))) return;
    const line = h('small', 'settings-effective'); line.dataset.effectiveFor = key;
    line.textContent = `在 ${scopePath(data)} 实际生效：${shownSetting(key, actual, data)}${by ? ` · 来自${by}` : ''}`;
    if (by) line.title = '这个值由优先级更高的设置来源决定；修改这里的默认值不会改变它。';
    item.querySelector('.settings-row-text').append(line);
  }
  // Folder picker: the workspace root and its top-level folders (the server checks it stays inside /workspace).
  function scopeRow(tab) {
    const current = (tab === 'config' ? ui.config?.scope?.directory : ui.settings?.scope?.directory) ?? scopeDir();
    const options = [{ value: '', label: '/workspace（根目录）' }, ...(ui.scopes || []).map(name => ({ value: name, label: '/workspace/' + name }))];
    if (current && !options.some(item => item.value === current)) options.push({ value: current, label: '/workspace/' + current });
    const select = selectControl(options, current, value => {
      ui.scope = value;
      if (tab === 'config') { ui.config = null; renderConfig(); loadConfig(value); } else { ui.settings = null; renderClaude(); loadSettings(value); }
    });
    select.dataset.scopeSelect = tab; select.setAttribute('aria-label', '查看生效位置'); select.disabled = Boolean(ui.saving);
    if (!ui.scopes) loadScopes(tab);
    const item = row('查看生效位置', '项目的 .claude/settings.json 和 settings.local.json 会覆盖你的默认值。默认是当前打开的对话所在的文件夹。', select);
    item.classList.add('settings-scope'); return item;
  }
  async function loadScopes(tab) {
    const held = token(); ui.scopes = [];
    try {
      const data = await api('/api/files?path=');
      if (!live(held)) return;
      ui.scopes = data.entries.filter(entry => entry.type === 'directory' && !entry.name.startsWith('.')).map(entry => entry.name);
    } catch { return; }
    // Added in place, so nothing the user is typing is re-rendered away.
    for (const select of document.querySelectorAll('[data-scope-select]')) {
      for (const name of ui.scopes) if (![...select.options].some(option => option.value === name)) { const option = h('option', '', '/workspace/' + name); option.value = name; select.append(option); }
    }
    void tab;
  }

  /* ───────── effort slider (low → max) ───────── */
  // levels: the steps this model supports. maxSessionOnly: the saved default cannot be 'max' (session-only in Claude Code).
  function effortSlider(levels, value, onChange, { maxSessionOnly = false, disabled = false } = {}) {
    const box = h('div', 'effort-slider');
    const steps = levels.length ? levels : ['low', 'medium', 'high', 'xhigh', 'max'];
    const input = h('input'); input.type = 'range'; input.min = 0; input.max = steps.length - 1; input.step = 1;
    input.value = Math.max(0, steps.indexOf(value)); input.disabled = disabled; input.setAttribute('aria-label', '思考强度');
    input.setAttribute('aria-valuetext', EFFORT_LABELS[steps[input.value]] || steps[input.value]);
    const ticks = h('div', 'effort-ticks');
    steps.forEach((level, index) => {
      const tick = h('button', 'effort-tick' + (level === value ? ' selected' : '') + (maxSessionOnly && level === 'max' ? ' session-only' : ''), EFFORT_LABELS[level] || level);
      tick.type = 'button'; tick.disabled = disabled || (maxSessionOnly && level === 'max');
      if (maxSessionOnly && level === 'max') tick.title = '“最大”只能用于单个对话，不能保存为默认值';
      tick.addEventListener('click', () => { input.value = index; commit(); });
      ticks.append(tick);
    });
    const commit = () => {
      let level = steps[Number(input.value)];
      if (maxSessionOnly && level === 'max') { level = steps[steps.length - 2] || level; input.value = steps.indexOf(level); toast('“最大”只能用于单个对话，默认值最高为“超高”。'); }
      input.setAttribute('aria-valuetext', EFFORT_LABELS[level] || level);
      for (const tick of ticks.children) tick.classList.toggle('selected', tick.textContent === (EFFORT_LABELS[level] || level));
      if (level !== value) onChange(level);
    };
    input.addEventListener('change', commit);
    box.append(input, ticks);
    box.style.setProperty('--steps', steps.length);
    return box;
  }

  /* ───────── Claude Code 配置 (every /config option) ───────── */
  async function loadConfig(directory = scopeDir()) {
    const held = token(); const seq = ++ui.configSeq;
    let data = null; let failure = null;
    try { data = await api(withDirectory('/api/claude/config', directory)); } catch (error) { failure = error; }
    if (!live(held) || seq !== ui.configSeq) return;
    if (failure) ui.configError = failure.status === 404 ? '当前后端还没有配置接口，需要先部署 v1.4 的后端。' : failure.message;
    else { ui.config = data; ui.configError = ''; }
    if (ui.tab === 'config') renderConfig();
  }
  const enumLabel = value => ENUM_LABELS[value] || String(value);
  function shownValue(item) {
    if (item.value === null || item.value === undefined) return '未设置';
    if (item.type === 'boolean') return item.value ? '开' : '关';
    return enumLabel(item.value);
  }
  async function saveConfig(item, value) {
    if (ui.saving) return;
    const held = token(); const directory = ui.config?.scope?.directory ?? scopeDir();
    ui.saving = item.key; ui.configSeq++;
    for (const node of panel('config').querySelectorAll('select, input, button.switch')) node.disabled = true;
    configStatus(item.key, '保存中…');
    let result = null; let failure = null;
    try { result = await api('/api/claude/settings', { method: 'PUT', json: { key: item.key, value, directory } }); } catch (error) { failure = error; }
    if (!live(held)) return;
    ui.saving = null;
    if (failure) { renderConfig(); configStatus(item.key, '没有保存：' + failure.message, 'error'); return; }
    ui.config = result.config; ui.configError = ''; renderConfig();
    const [text, kind] = saveOutcome(result, raw => shownValue({ ...item, value: raw }));
    configStatus(item.key, text, kind);
  }
  function configStatus(key, text, kind = '') {
    const node = panel('config').querySelector(`[data-config-status="${CSS.escape(key)}"]`); if (!node) return;
    node.textContent = text; node.className = 'settings-status ' + kind;
  }
  function renderConfig() {
    const root = panel('config'); if (!root) return;
    root.replaceChildren(heading('Claude Code 配置', 'Claude Code 的 /config 全部选项。保存在 ~/.claude/settings.json 的可以直接修改（修改的是你的默认值）；保存在 ~/.claude.json 的（那里也存着登录信息）只显示当前值，请在终端的 /config 里改。'));
    const open = h('button', 'secondary small', '在终端中打开 /config'); open.type = 'button'; open.id = 'config-open-terminal';
    open.addEventListener('click', () => openInTerminal('/config'));
    root.firstElementChild.append(open);
    root.append(scopeRow('config'));
    if (!ui.config) { root.append(ui.configError ? h('div', 'settings-error', '读取配置失败：' + ui.configError) : h('p', 'settings-loading', '正在向 Claude Code 读取配置…')); return; }
    for (const group of ui.config.groups) {
      const section = h('section', 'config-group'); section.dataset.group = group.id;
      section.append(h('h4', '', group.label)); if (group.note) section.append(h('p', 'usage-note', group.note));
      for (const item of group.items) {
        let control;
        // Writable items edit the user default; what is in force in the chosen folder is shown under them.
        const mine = item.writable && 'userValue' in item ? item.userValue : item.value;
        if (item.writable && item.type === 'boolean') control = toggleControl(Boolean(mine), value => saveConfig(item, value), item.label);
        else if (item.writable && item.type === 'enum') control = selectControl(item.options.map(value => ({ value, label: enumLabel(value) })), mine ?? item.options[0], value => saveConfig(item, value));
        else { control = h('span', 'config-readonly'); control.append(h('span', 'config-value', shownValue(item)), h('span', 'config-badge', item.storage === 'global' ? '终端设置' : item.storage === 'cloud' ? '需在终端授权' : '只读')); }
        const description = [item.description, item.note].filter(Boolean).join(' ') || `终端 /config 里的“${item.cli}”。`;
        const node = row(item.label, description, control); node.dataset.key = item.key;
        const status = h('small', 'settings-status'); status.dataset.configStatus = item.key; node.querySelector('.settings-row-text').append(status);
        if (item.writable && (item.overridden || ('userValue' in item && JSON.stringify(item.userValue) !== JSON.stringify(item.value)))) {
          const line = h('small', 'settings-effective'); line.dataset.effectiveFor = item.key;
          line.textContent = `在 ${scopePath(ui.config)} 实际生效：${shownValue(item)}${item.overriddenBy ? ' · 来自' + item.overriddenBy : ''}`;
          node.querySelector('.settings-row-text').append(line);
        }
        section.append(node);
      }
      root.append(section);
    }
  }

  /* ───────── 面板 (dialog commands as windows) ───────── */
  function renderPanels() {
    const root = panel('panels'); if (!root) return;
    root.replaceChildren(heading('面板', '终端里会打开界面的命令，在这里用窗口查看。数据由 Claude Code 自己提供；在对话里直接输入这些命令也会打开对应窗口。'));
    const grid = h('div', 'panel-grid');
    for (const [name, info] of Object.entries(PANELS)) {
      const card = h('button', 'panel-card'); card.type = 'button'; card.dataset.panel = name;
      const glyph = h('span', 'panel-card-icon'); glyph.append(icon(info.glyph));
      const text = h('span', 'panel-card-text'); text.append(h('strong', '', info.title), h('code', '', info.command), h('small', '', info.description));
      card.append(glyph, text); card.addEventListener('click', () => openPanel(name)); grid.append(card);
    }
    root.append(grid);
    const terminal = h('section', 'config-group'); terminal.append(h('h4', '', '需要终端界面的命令'), h('p', 'usage-note', '这些命令依赖 Claude Code 的终端界面，会在一个新的原生终端里打开。'));
    for (const item of TERMINAL_COMMANDS) {
      const button = h('button', 'secondary small', '在终端中打开'); button.type = 'button'; button.dataset.terminalCommand = item.command;
      button.addEventListener('click', () => openInTerminal(item.command));
      terminal.append(row(item.command, item.description, button));
    }
    root.append(terminal);
  }
  async function openPanel(name) {
    const info = PANELS[name]; if (!info || !state.authenticated) return;
    // Each opening has its own number: a slower reply for an earlier panel (or conversation, or login) is dropped.
    const held = token(); const seq = ++ui.panelSeq;
    const current = () => live(held) && seq === ui.panelSeq && q('#panel-dialog').open;
    ui.panel = name;
    const dialog = q('#panel-dialog');
    q('#panel-title').textContent = `${info.title}  ${info.command}`;
    q('#panel-subtitle').textContent = info.description;
    q('#panel-body').replaceChildren(h('p', 'settings-loading', '正在向 Claude Code 读取…'));
    if (!dialog.open) dialog.showModal();
    const conversation = typeof ChatUI !== 'undefined' ? ChatUI.session : null;
    let data = null; let note = '';
    try {
      if ((name === 'context' || name === 'cost') && conversation) {
        try { data = await api(`/api/chat/${conversation.id}/inspect?kind=${name}`); note = `对话「${conversation.name}」`; }
        catch (error) { if (name === 'cost') throw error; note = error.message + ' 下面是新会话的基准占用。'; }
      } else if (name === 'cost') throw new Error('先打开一段对话，再查看它的费用。');
      if (!data) data = await api('/api/claude/panels/' + name);
      if (name === 'context' && !conversation) note = '没有打开的对话，下面是新会话的基准占用。';
    } catch (error) { if (current()) q('#panel-body').replaceChildren(h('div', 'settings-error', error.message)); return; }
    if (!current()) return;
    if (conversation && (typeof ChatUI === 'undefined' || ChatUI.session?.id !== conversation.id)) { q('#panel-body').replaceChildren(h('div', 'settings-error', '对话已经切换，点“刷新”读取当前对话。')); return; }
    q('#panel-body').replaceChildren(...renderPanelBody(name, data, note));
  }
  function list(items, render, empty) {
    if (!items?.length) return h('p', 'usage-note', empty);
    const node = h('ul', 'panel-list');
    for (const item of items) { const li = h('li'); render(li, item); node.append(li); }
    return node;
  }
  const pairs = (li, object, skip = []) => {
    for (const [key, value] of Object.entries(object || {})) {
      if (skip.includes(key) || value === null || value === undefined || value === '') continue;
      li.append(h('span', 'panel-pair', `${key}: ${typeof value === 'object' ? (Array.isArray(value) ? value.length + ' 项' : JSON.stringify(value).slice(0, 120)) : value}`));
    }
  };
  function renderPanelBody(name, data, note) {
    const nodes = []; if (note) nodes.push(h('p', 'panel-note', note));
    switch (name) {
      case 'context': {
        const percent = Math.round(data.percentage ?? (data.totalTokens / data.maxTokens) * 100);
        nodes.push(meter(`已用 ${Number(data.totalTokens || 0).toLocaleString()} / ${Number(data.maxTokens || 0).toLocaleString()} tokens`, percent, null, null, data.isAutoCompactEnabled ? `自动压缩阈值 ${Number(data.autoCompactThreshold || 0).toLocaleString()}` : '自动压缩已关闭'));
        nodes.push(list((data.categories || []).filter(item => item.kind !== 'free'), (li, item) => { li.append(h('strong', '', item.name || item.id), h('span', 'panel-pair', `${Number(item.tokens || 0).toLocaleString()} tokens${item.isDeferred ? '（按需加载）' : ''}`)); }, '没有分类数据。'));
        break;
      }
      case 'cost': nodes.push(Object.assign(h('pre', 'panel-pre'), { textContent: data.text || JSON.stringify(data, null, 2) })); break;
      case 'memory':
        nodes.push(h('h4', 'panel-heading', '指令文件'));
        nodes.push(list(data.files, (li, item) => { li.append(h('strong', '', item.label || item.kind), h('span', 'panel-pair', item.path || ''), h('span', 'panel-badge ' + (item.exists ? 'on' : ''), item.exists ? '已存在' : '未创建')); }, '没有指令文件。'));
        if (data.memories?.length) { nodes.push(h('h4', 'panel-heading', '已保存的记忆')); nodes.push(list(data.memories, (li, item) => { li.append(h('strong', '', item.name || item.title || item.label || '记忆')); pairs(li, item, ['name', 'title', 'label']); }, '')); }
        if (data.auto_memory) nodes.push(h('p', 'usage-note', `自动记忆：${data.auto_memory.status === 'on' || data.auto_memory.enabled ? '开启' : '关闭'}。编辑记忆文件可在“项目文件”里打开，或在终端里用 /memory。`));
        break;
      case 'mcp': nodes.push(list(data.servers, (li, item) => { li.append(h('strong', '', item.name || '服务器'), h('span', 'panel-badge ' + (/connected|ok/i.test(item.status) ? 'on' : ''), item.status || '未知')); pairs(li, item, ['name', 'status', 'tools']); if (Array.isArray(item.tools)) li.append(h('span', 'panel-pair', `${item.tools.length} 个工具`)); }, '没有配置 MCP 服务器。添加或管理请在终端里使用 /mcp。')); break;
      case 'permissions':
        nodes.push(list(data.rules, (li, item) => { li.append(h('strong', '', item.rule || item.ruleValue || item.toolName || JSON.stringify(item).slice(0, 80)), h('span', 'panel-badge ' + (item.behavior === 'allow' ? 'on' : ''), item.behavior || '')); if (item.source) li.append(h('span', 'panel-pair', '来源：' + item.source)); }, '没有自定义的权限规则。'));
        if (data.directories?.length) nodes.push(h('p', 'usage-note', '工作目录：' + data.directories.map(item => typeof item === 'string' ? item : item.path).join('、')));
        break;
      case 'skills': nodes.push(list(data.skills, (li, item) => { li.append(h('strong', '', item.name || '技能')); pairs(li, item, ['name']); }, '没有额外的技能。')); break;
      case 'hooks':
        nodes.push(list(data.hooks, (li, item) => { li.append(h('strong', '', item.event || item.name || 'hook')); pairs(li, item, ['event', 'name']); }, '没有配置 hooks。添加请在终端里使用 /hooks。'));
        if (data.catalog?.length) { const details = h('details', 'panel-details'); details.append(h('summary', '', `可用事件（${data.catalog.length}）`), list(data.catalog, (li, item) => { li.append(h('strong', '', item.name), h('span', 'panel-pair', item.summary || '')); }, '')); nodes.push(details); }
        break;
      case 'agents': nodes.push(list(data.agents, (li, item) => { li.append(h('strong', '', item.name), h('span', 'panel-pair', item.description || '')); }, '没有子代理。')); break;
      case 'status':
        for (const section of data.sections || []) {
          nodes.push(h('h4', 'panel-heading', section.title));
          const dl = h('dl', 'settings-about'); for (const item of section.rows || []) dl.append(h('dt', '', item.label), h('dd', '', item.value)); nodes.push(dl);
        }
        break;
      default: nodes.push(Object.assign(h('pre', 'panel-pre'), { textContent: JSON.stringify(data, null, 2) }));
    }
    return nodes;
  }
  function openInTerminal(command) {
    q('#settings-dialog').open && q('#settings-dialog').close();
    q('#panel-dialog').open && q('#panel-dialog').close();
    if (typeof window.openTerminalCommand === 'function') window.openTerminalCommand(command);
  }

  /* ───────── 关于 ───────── */
  function renderAbout() {
    const root = panel('about'); if (!root) return;
    root.replaceChildren(heading('关于'));
    const about = ui.settings?.about || {};
    const list = h('dl', 'settings-about');
    const add = (term, value) => { list.append(h('dt', '', term), h('dd', '', value || '—')); };
    add('网页账号', currentAccount || 'account');
    add('Claude 订阅', about.subscription || ui.usage?.subscriptionLabel);
    add('Claude Code', about.claudeVersion);
    add('网络出口', q('#network-label')?.textContent);
    add('网页工作台', 'v1.6.0');
    root.append(list, h('p', 'usage-note', '账号、隐私和账单在 claude.ai 的网页设置里管理；这里只显示本工作台能用到的内容。'));
  }

  /* ───────── sidebar button & lifecycle ───────── */
  // Everything the previous login loaded or was loading is forgotten: data, errors, flags, folder choice,
  // panel and the windows' contents. The epoch bump makes every reply still in flight a no-op.
  function forget() {
    ui.epoch++; clearInterval(ui.pollTimer); clearTimeout(ui.refreshTimer);
    Object.assign(ui, blankState());
    for (const node of document.querySelectorAll('[data-settings-panel]')) node.replaceChildren();
    q('#panel-body')?.replaceChildren(); if (q('#panel-title')) q('#panel-title').textContent = ''; if (q('#panel-subtitle')) q('#panel-subtitle').textContent = '';
    q('#settings-dialog')?.open && q('#settings-dialog').close();
    q('#panel-dialog')?.open && q('#panel-dialog').close();
    renderUsageButton();
  }
  function start() {
    forget();
    applyPrefs();
    loadUsage(false); loadSettings(draftProject());
    ui.pollTimer = setInterval(() => { if (state.authenticated && !document.hidden) loadUsage(false); }, 3 * 60_000);
  }
  function stop() { forget(); document.body.dataset.chatFont = PREF_DEFAULTS.chatFont; }
  function setup() {
    q('#usage-button').addEventListener('click', () => open('usage'));
    q('#open-settings').addEventListener('click', () => open('general'));
    for (const button of document.querySelectorAll('[data-settings-tab]')) button.addEventListener('click', () => select(button.dataset.settingsTab));
    q('#panel-refresh').addEventListener('click', () => ui.panel && openPanel(ui.panel));
    // A finished turn changes usage: refresh shortly after (the backend caches for a minute anyway).
    window.addEventListener('chat-status', event => {
      if (event.detail?.status?.activity !== 'idle') return;
      clearTimeout(ui.refreshTimer); const held = token(); ui.refreshTimer = setTimeout(() => { if (live(held)) loadUsage(false); }, 15_000);
    });
  }
  return { setup, start, stop, open, pref, applyPrefs, openPanel, effortSlider, PANELS, draftDefaults,
    // Effort steps a model supports (from Claude Code's model list), for the conversation's model menu.
    effortLevels(model) { const models = ui.settings?.options?.models || []; return (models.find(item => item.value === model) || models.find(item => item.value === 'default'))?.effortLevels || ['low', 'medium', 'high', 'xhigh', 'max']; },
    EFFORT_LABELS };
})();
