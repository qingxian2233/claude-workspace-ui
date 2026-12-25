'use strict';
const $ = selector => document.querySelector(selector);
const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg'); svg.setAttribute('class', 'icon'); svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use'); use.setAttribute('href', '#i-' + name); svg.append(use); return svg;
}
const isMobile = () => matchMedia('(max-width:760px)').matches;
function greeting() { const hour = new Date().getHours(); return hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 13 ? '中午好' : hour < 18 ? '下午好' : '晚上好'; }
const state = { sessions: [], active: null, directory: '', files: [], socket: null, generation: 0, tabs: [], events: null, eventsTimer: null,
  editorPath: null, editorOriginal: '', authenticated: false, authEpoch: 0, reconnectTimer: null,
  role: 'member', remoteBrowserUrl: '', canUseRemoteBrowser: false,
  sessionFilter: 'all', sidebarView: localStorage.getItem('cw-sidebar-view') === 'files' ? 'files' : 'sessions',
  fontSize: Number(localStorage.getItem('cw-font')) || 14 };
let terminal, fitAddon, toastTimer;
let filesRefreshSeq = 0, filesDirectoryRequested = null;
let actionResolve = null, actionIsPrompt = false;
function finishAction(value) {
  const resolve = actionResolve; actionResolve = null;
  $('#action-dialog').close(); resolve?.(value);
}
function actionDialog(message, value, promptMode) {
  if (actionResolve) return Promise.resolve(promptMode ? null : false);
  actionIsPrompt = promptMode;
  $('#action-title').textContent = promptMode ? message : '确认操作';
  $('#action-message').textContent = promptMode ? '输入名称，然后保存。' : message;
  $('#action-input-row').classList.toggle('hidden', !promptMode);
  $('#action-value').value = value || '';
  $('#action-confirm').textContent = promptMode ? '保存' : '确认';
  const result = new Promise(resolve => { actionResolve = resolve; });
  $('#action-dialog').showModal();
  if (promptMode) { $('#action-value').focus(); $('#action-value').select(); }
  return result;
}
const uiPrompt = (message, value = '') => actionDialog(message, value, true);
const uiConfirm = message => actionDialog(message, '', false);
const controls = { escape: '\x1b', tab: '\t', interrupt: '\x03', up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', right: '\x1b[C', newline: '\n', enter: '\r' };
let currentAccount = '';
let shownAccount = '';
// Per-account browser storage: the gateway serves every account from the same origin.
const accountStore = {
  key: name => `cw:${currentAccount || 'anonymous'}:${name}`,
  get(name, fallback = null) { try { const raw = localStorage.getItem(this.key(name)); return raw === null ? fallback : JSON.parse(raw); } catch { return fallback; } },
  set(name, value) { try { if (value === null || value === undefined) localStorage.removeItem(this.key(name)); else localStorage.setItem(this.key(name), JSON.stringify(value)); } catch { /* quota */ } },
};
$('#account-name').value = '';

function toast(message) {
  $('#toast').textContent = message;
  $('#toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.add('hidden'), 4500);
}
function showLogin() {
  state.authEpoch++;
  state.authenticated = false;
  ChatUI.endLogin();
  FilesUI.reset();
  filesRefreshSeq++; filesDirectoryRequested = null;
  if (actionResolve) finishAction(actionIsPrompt ? null : false);
  state.generation++;
  // Also on an expired session (401): settings, usage and panels of that login are dropped and their windows closed.
  SettingsUI.stop(); NasUI.reset();
  clearTimeout(state.reconnectTimer);
  state.socket?.close(); state.socket = null;
  state.role = 'member'; state.remoteBrowserUrl = ''; state.canUseRemoteBrowser = false;
  $('#open-login-browser').classList.add('hidden');
  $('#app').classList.add('hidden'); $('#login').classList.remove('hidden');
  $('#access-key').focus();
  $('#browser-auth-url').value = '';
}
function clearAccountView() {
  filesRefreshSeq++; filesDirectoryRequested = null;
  $('#file-export-source').value = ''; $('#file-export-result').classList.add('hidden'); exportedFile = null;
  state.active = null; state.sessions = []; state.directory = ''; state.files = []; state.tabs = [];
  closeEvents(); SettingsUI.stop(); FilesUI.reset(); NasUI.reset();
  state.editorPath = null; state.editorOriginal = ''; $('#editor').value = ''; ChatUI.reset();
  $('#editor-panel').classList.add('hidden');
  $('#compose-input').value = ''; $('#browser-auth-url').value = '';
  $('#session-filter').value = ''; $('#file-filter').value = ''; state.sessionFilter = 'all';
  setCompose(false); selectSidebarView('sessions', false);
  terminal?.reset(); showEmpty(true);
}
async function api(url, options = {}) {
  const authEpoch = state.authEpoch;
  const headers = { 'X-Workspace-Request': '1', ...options.headers };
  if (options.json) { headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(options.json); }
  const response = await fetch(url, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && state.authenticated && authEpoch === state.authEpoch) showLogin();
    const error = new Error(data.error || `请求失败 (${response.status})`); error.status = response.status; throw error;
  }
  return data;
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function connection(label, color = 'muted') {
  const node = $('#connection-status'); node.replaceChildren(element('span', `dot ${color}`), document.createTextNode(label));
  $('#send-composed').disabled = color !== 'green';
}
function relativeJoin(directory, name) { return directory ? directory + '/' + name : name; }
function shellQuote(value) { return "'" + value.replaceAll("'", "'\\''") + "'"; }
function send(data) {
  if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({ type: 'input', data }));
  else toast('终端未连接，请重连后操作。');
}
function initTerminal() {
  terminal = new Terminal({ cursorBlink: true, fontSize: state.fontSize, lineHeight: 1.25,
    fontFamily: '"Cascadia Code", "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", monospace',
    scrollback: 20000, convertEol: false, allowTransparency: false,
    theme: { background: '#1b1a19', foreground: '#e6e3da', cursor: '#d88a6d', cursorAccent: '#1b1a19',
      selectionBackground: '#d88a6d45', black: '#2e2d2a', red: '#e08a7c', green: '#a3c293', yellow: '#dcbf85', blue: '#8fb0d3',
      magenta: '#c9a3c9', cyan: '#8cc2bd', white: '#d9d5ca', brightBlack: '#7d7a72', brightRed: '#eea597', brightGreen: '#b9d4a9',
      brightYellow: '#ecd29e', brightBlue: '#a9c5e3', brightMagenta: '#dbb9db', brightCyan: '#a6d6d1', brightWhite: '#f5f3ec' } });
  fitAddon = new FitAddon.FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(new WebLinksAddon.WebLinksAddon((event, uri) => {
    if (!/^https?:\/\//i.test(uri)) return;
    const target = new URL(uri);
    if (state.canUseRemoteBrowser && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(target.hostname)
        && /oauth|authorize/i.test(target.pathname)) {
      showBrowserDialog(uri);
      navigator.clipboard.writeText(uri).then(() => toast('授权链接已复制，请在远程 Firefox 中打开。')).catch(() => {});
    } else window.open(uri, '_blank', 'noopener,noreferrer');
  }));
  terminal.open($('#terminal'));
  terminal.onData(send);
  terminal.onResize(({ cols, rows }) => {
    if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({ type: 'resize', cols, rows }));
  });
  terminal.attachCustomKeyEventHandler(event => {
    if (event.type !== 'keydown') return true;
    if (event.ctrlKey && event.shiftKey && event.code === 'KeyC') {
      if (terminal.hasSelection()) navigator.clipboard.writeText(terminal.getSelection()).then(() => toast('已复制选中内容。')).catch(() => toast('请使用浏览器复制菜单。'));
      return false;
    }
    const active = state.sessions.find(item => item.id === state.active);
    if (event.shiftKey && event.key === 'Enter' && active?.kind !== 'shell') { event.preventDefault(); send(controls.newline); return false; }
    return true;
  });
  new ResizeObserver(() => requestAnimationFrame(() => { if (!$('#terminal-frame').classList.contains('hidden')) fitAddon.fit(); })).observe($('#terminal-frame'));
}
function fit() { requestAnimationFrame(() => { try { fitAddon.fit(); } catch {} }); }
const isChat = session => session?.kind === 'chat';
const sessionClass = session => isChat(session) ? 'chat' : session.kind === 'shell' ? 'shell' : 'claude';
const sessionGlyph = session => isChat(session) ? 'chat' : session.kind === 'shell' ? 'terminal' : 'spark';
const activityTime = session => (isChat(session) ? session.status?.updatedAt || session.updatedAt : 0) || Date.parse(session.createdAt) || 0;
// One label per conversation, from the backend's task state (not from this page's connection).
function chatStatus(session) {
  const st = { ...(session.status || {}), ...(ChatUI.stateOf(session.id) ? summarize(ChatUI.stateOf(session.id)) : {}) };
  const link = ChatUI.connectionOf(session.id);
  if (st.error) return { key: 'error', label: '异常', title: st.error };
  if (st.writer === 'terminal') return { key: 'terminal', label: '终端中', title: '这段对话正在原生终端中继续' };
  if (st.writer === 'transferring') return { key: 'busy', label: '交接中' };
  if (st.pending) return { key: 'waiting', label: '等待确认' };
  if (st.activity === 'generating') return { key: 'busy', label: '生成中' };
  if (st.activity === 'interrupting') return { key: 'busy', label: '正在停止' };
  if (st.process === 'starting') return { key: 'busy', label: '启动中' };
  if (link === 'unavailable') return { key: 'error', label: '不可用', title: '对话暂时不可用：' + ChatUI.unavailableReason };
  if (link) return { key: 'connecting', label: link === 'lost' ? '重新连接中' : '连接中' };
  if (st.lastTurn === 'stopped') return { key: 'stopped', label: '已停止' };
  return { key: 'idle', label: '空闲' };
}
function summarize(live) {
  return { activity: live.activity, process: live.process, writer: live.writer, lastTurn: live.lastTurn, pending: (live.pending || []).length, error: live.error?.message || null };
}
let renderQueued = false;
function scheduleRenderSessions() { if (renderQueued) return; renderQueued = true; requestAnimationFrame(() => { renderQueued = false; renderSessions(); }); }
function renderSessions() {
  // Terminals that carry a conversation (handoff) are reached through that conversation, not listed twice.
  const listed = state.sessions.filter(session => !session.linkedChat);
  const archived = listed.filter(session => isChat(session) && session.archived);
  $('#session-count').textContent = listed.length - archived.length;
  $('#archived-count').textContent = archived.length ? String(archived.length) : '';
  const list = $('#session-list'); list.replaceChildren();
  const query = $('#session-filter').value.trim().toLocaleLowerCase();
  const filter = state.sessionFilter;
  const sessions = listed.filter(session => (!query || `${session.name} ${session.directory || ''}`.toLocaleLowerCase().includes(query))
    && (filter === 'archived' ? isChat(session) && session.archived : !(isChat(session) && session.archived))
    && (filter === 'all' || filter === 'archived' || (filter === 'chat' ? isChat(session) : !isChat(session))))
    .sort((a, b) => activityTime(b) - activityTime(a));
  if (!sessions.length) list.append(element('p', 'session-empty', filter === 'archived' ? '没有归档的对话。' : listed.length ? '没有匹配的会话，试试其他名称或类型。' : '还没有会话。新建一个对话，开始今天的工作。'));
  for (const session of sessions) {
    const chat = isChat(session);
    const row = element('div', `session-item ${sessionClass(session)}` + (session.id === state.active ? ' active' : '') + (session.archived ? ' archived' : ''));
    row.dataset.id = session.id; row.setAttribute('role', 'button'); row.tabIndex = 0;
    row.title = `${session.name} · /workspace${session.directory ? '/' + session.directory : ''}`;
    const glyph = element('span', 'session-icon'); glyph.append(icon(sessionGlyph(session))); row.append(glyph);
    const details = element('span', 'session-text'); details.append(element('strong', '', session.name));
    const where = session.directory ? session.directory : 'workspace';
    if (chat) {
      const status = chatStatus(session);
      row.dataset.status = status.key;
      const sub = element('small'); sub.append(element('span', 'status-label ' + status.key, status.label), document.createTextNode(' · ' + where));
      if (status.title) sub.title = status.title;
      details.append(sub);
    } else details.append(element('small', '', session.available ? `${session.kind === 'shell' ? 'Shell 终端' : 'Claude 终端'} · ${where}` : '已停止 · 可恢复 Claude 历史'));
    row.append(details);
    if (chat) row.append(element('span', 'status-dot ' + chatStatus(session).key));
    else row.append(session.running ? element('span', 'dot green') : element('span', 'session-ended', session.available ? '已退出' : '已停止'));
    if (chat) {
      const more = element('button', 'icon-button session-more'); more.type = 'button'; more.setAttribute('aria-label', `「${session.name}」的操作`); more.title = '重命名、归档或删除';
      more.append(icon('more'));
      more.addEventListener('click', event => { event.stopPropagation(); openItemMenu(more, session); });
      row.append(more);
    }
    row.addEventListener('click', () => activate(session.id));
    row.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(session.id); } });
    list.append(row);
  }
  renderSessionTabs();
  for (const button of document.querySelectorAll('[data-session-filter]')) {
    const selected = button.dataset.sessionFilter === state.sessionFilter;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
  }
}
// Tabs are only this browser's list of opened sessions; closing one never stops or deletes anything.
function renderSessionTabs() {
  const list = $('#session-tabs'); list.replaceChildren();
  state.tabs = state.tabs.filter(id => state.sessions.some(session => session.id === id));
  const active = state.sessions.find(session => session.id === state.active);
  const tabs = state.tabs.map(id => state.sessions.find(session => session.id === id));
  if (!tabs.length) list.append(element('span', 'session-tab-empty', '选择或创建一个会话，开始工作'));
  for (const session of tabs) {
    const selected = session.id === state.active;
    const tab = element('div', `session-tab ${sessionClass(session)}` + (selected ? ' selected' : ''));
    const button = element('button', 'session-tab-main'); button.type = 'button';
    button.setAttribute('role', 'tab'); button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected || (!active && session === tabs[0]) ? 0 : -1;
    button.title = session.name;
    button.append(icon(sessionGlyph(session)), element('strong', '', session.name));
    if (isChat(session)) { const status = chatStatus(session); if (!['idle', 'stopped'].includes(status.key)) button.append(element('span', 'status-dot ' + status.key)); }
    button.addEventListener('click', () => activate(session.id));
    const close = element('button', 'session-tab-close'); close.type = 'button'; close.title = '关闭标签（不停止任务）'; close.setAttribute('aria-label', `关闭标签「${session.name}」`);
    close.append(icon('close'));
    close.addEventListener('click', event => { event.stopPropagation(); closeTab(session.id); });
    tab.append(button, close); list.append(tab);
  }
  $('#compose-note').textContent = active ? `发送到「${active.name}」 · Ctrl Enter 发送` : '直接发送到原生终端 · Ctrl Enter 发送';
}
function openTab(id) {
  if (!state.tabs.includes(id)) state.tabs.push(id);
  if (state.tabs.length > 10) state.tabs.splice(state.tabs.findIndex(tab => tab !== id), 1);
  accountStore.set('tabs', state.tabs);
}
function closeTab(id) {
  const index = state.tabs.indexOf(id); if (index < 0) return;
  state.tabs.splice(index, 1); accountStore.set('tabs', state.tabs);
  if (state.active === id) { const next = state.tabs[index] || state.tabs[index - 1]; if (next) activate(next); else showEmpty(); }
  else renderSessionTabs();
}
function openItemMenu(anchor, session) {
  const menu = $('#item-menu'); menu.replaceChildren(); menu.classList.remove('file-menu'); menu.setAttribute('aria-label', '对话操作');
  const items = [
    ['pencil', '重命名', () => renameConversation(session)],
    session.archived ? ['history', '恢复到列表', () => archiveConversation(session, false)] : ['archive', '归档', () => archiveConversation(session, true)],
    ['trash', '删除…', () => deleteConversation(session), 'danger'],
  ];
  for (const [glyph, label, run, kind] of items) {
    const button = element('button', 'menu-item' + (kind ? ' ' + kind : '')); button.type = 'button'; button.setAttribute('role', 'menuitem');
    button.append(icon(glyph), element('span', '', label));
    button.addEventListener('click', () => { closeItemMenu(); run(); });
    menu.append(button);
  }
  const box = anchor.getBoundingClientRect();
  menu.style.top = Math.min(innerHeight - 140, box.bottom + 4) + 'px'; menu.style.left = Math.max(8, Math.min(innerWidth - 188, box.right - 180)) + 'px';
  menu.classList.remove('hidden'); menu.querySelector('button')?.focus();
}
function closeItemMenu() { $('#item-menu').classList.add('hidden'); }
async function renameConversation(session) {
  const name = await uiPrompt('对话名称', session.name); if (!name?.trim()) return;
  try { await api('/api/sessions/' + session.id, { method: 'PATCH', json: { name: name.trim() } }); await refreshSessions(); }
  catch (error) { toast(error.message); }
}
// Archive hides a conversation from the main list; nothing is deleted and it can be restored.
async function archiveConversation(session, archived) {
  try {
    if (archived) {
      const live = ChatUI.stateOf(session.id); const status = live ? summarize(live) : session.status || {};
      if (status.activity && status.activity !== 'idle') {
        if (!await uiConfirm(`「${session.name}」正在生成。\n\n归档前需要先停止本轮生成（对话和记录都会保留）。停止并归档？`)) return;
        if (ChatUI.session?.id !== session.id) activate(session.id);
        await new Promise(resolve => setTimeout(resolve, 600));
        ChatUI.interrupt();
        for (let i = 0; i < 40 && ChatUI.stateOf(session.id)?.activity !== 'idle'; i++) await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    await api('/api/sessions/' + session.id, { method: 'PATCH', json: { archived } });
    if (archived) {
      if (state.active === session.id) showEmpty();
      closeTab(session.id);
      toast(`已归档「${session.name}」。在侧栏“已归档”中可以恢复。`);
    } else toast(`已恢复「${session.name}」。`);
    await refreshSessions();
  } catch (error) { toast(error.message); }
}
// Delete: the dialog states exactly what is removed (web entry only, or also Claude's transcript).
function deleteConversation(session) {
  const dialog = $('#delete-chat-dialog');
  $('#delete-chat-name').textContent = session.name;
  $('#delete-chat-keep').checked = true; $('#delete-chat-confirm-row').classList.add('hidden'); $('#delete-chat-ack').checked = false;
  updateDeleteDialog();
  dialog.dataset.id = session.id; dialog.showModal();
}
function updateDeleteDialog() {
  const purge = $('#delete-chat-purge').checked;
  $('#delete-chat-confirm-row').classList.toggle('hidden', !purge);
  $('#delete-chat-submit').disabled = purge && !$('#delete-chat-ack').checked;
  $('#delete-chat-submit').textContent = purge ? '永久删除' : '从列表删除';
}
async function submitDeleteDialog() {
  const dialog = $('#delete-chat-dialog'); const id = dialog.dataset.id; const purge = $('#delete-chat-purge').checked;
  const session = state.sessions.find(item => item.id === id); if (!session) return dialog.close();
  $('#delete-chat-submit').disabled = true;
  try {
    const result = await api(`/api/sessions/${id}${purge ? '?purge=1' : ''}`, { method: 'DELETE' });
    dialog.close();
    if (state.active === id) showEmpty();
    ChatUI.forget(id); closeTab(id);
    toast(purge ? (result.purged ? `已永久删除「${session.name}」及其 Claude 记录。` : result.purgeError ? `已删除「${session.name}」。${result.purgeError}` : `已删除「${session.name}」；没有找到对应的 Claude 记录文件。`)
      : `已从列表删除「${session.name}」。Claude 记录仍保留，可从“继续历史对话”找回。`);
    await refreshSessions();
  } catch (error) { toast(error.message); }
  finally { $('#delete-chat-submit').disabled = false; }
}
window.renameConversation = renameConversation; window.archiveConversation = archiveConversation; window.deleteConversation = deleteConversation;
// Account-wide status feed: sidebar states update while a conversation runs in the background.
function connectEvents() {
  if (!state.authenticated || state.events) return;
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws;
  try { ws = new WebSocket(`${protocol}//${location.host}/ws?events=1`); } catch { return; }
  state.events = ws;
  ws.addEventListener('message', event => {
    let data; try { data = JSON.parse(event.data); } catch { return; }
    if (data.type === 'status') {
      const session = state.sessions.find(item => item.id === data.id);
      if (session) { session.status = { ...(session.status || {}), ...data.status }; scheduleRenderSessions(); NasUI.conversationChanged(); }
    } else if (data.type === 'sessions-changed') refreshSessions().catch(() => {});
    // hello: marks set while this page was disconnected.
    else if (data.type === 'exchange-marks' || data.type === 'hello') NasUI.refreshMarks();
  });
  ws.addEventListener('close', () => {
    if (state.events === ws) state.events = null;
    if (state.authenticated) state.eventsTimer = setTimeout(connectEvents, 3000);
  });
  ws.addEventListener('error', () => {});
}
function closeEvents() { clearTimeout(state.eventsTimer); const ws = state.events; state.events = null; ws?.close(1000, 'logout'); }
function selectSidebarView(view, reveal = true) {
  state.sidebarView = view; $('#app').dataset.sidebarView = view;
  localStorage.setItem('cw-sidebar-view', view);
  for (const button of document.querySelectorAll('[data-sidebar-view]')) {
    const selected = button.dataset.sidebarView === view;
    button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
  }
  if (reveal && isMobile()) $('#sidebar').classList.add('open');
  if (reveal && !isMobile() && $('#app').classList.contains('sidebar-collapsed')) setSidebarCollapsed(false);
  fit();
}
function setSidebarCollapsed(collapsed) {
  $('#app').classList.toggle('sidebar-collapsed', collapsed);
  localStorage.setItem('cw-sidebar-collapsed', collapsed ? '1' : '0');
  const button = $('#collapse-sidebar'); const label = collapsed ? '展开侧栏' : '收起侧栏';
  button.setAttribute('aria-expanded', String(!collapsed)); button.setAttribute('aria-label', label); button.title = label;
  fit(); setTimeout(fit, 260);
}
function setCompose(open) {
  $('#compose-panel').classList.toggle('hidden', !open);
  $('#toggle-compose').setAttribute('aria-expanded', String(open));
  if (open) $('#compose-input').focus();
  fit();
}
function showBrowserDialog(url = '') {
  if (!state.canUseRemoteBrowser) return;
  $('#browser-auth-url').value = url;
  $('#browser-auth-link-row').classList.toggle('hidden', !url);
  $('#browser-dialog').showModal();
}
async function refreshSessions() {
  const authEpoch = state.authEpoch;
  const sessions = await api('/api/sessions');
  if (!state.authenticated || authEpoch !== state.authEpoch) return;
  state.sessions = sessions; renderSessions();
  const active = state.sessions.find(item => item.id === state.active);
  if (active) { $('#active-title').textContent = active.name; if (isChat(active)) ChatUI.open(active); else updateTerminalLink(active); }
  else if (state.active) showEmpty();
}
function showEmpty(keepStored = false) {
  state.active = null; state.generation++; clearTimeout(state.reconnectTimer); state.socket?.close(); state.socket = null;
  ChatUI.close(); $('#terminal-panel').classList.remove('hidden');
  $('#empty-state').classList.remove('hidden');
  for (const id of ['terminal-toolbar', 'terminal-frame', 'terminal-keys']) $('#' + id).classList.add('hidden');
  ChatUI.showWelcome();
  $('#active-title').textContent = '开始工作'; connection('就绪'); renderSessions();
  $('#welcome-greeting').textContent = `${greeting()}，${SettingsUI.pref('displayName') || currentAccount || 'account'}`;
  // Logging out keeps the remembered conversation; choosing “new chat” forgets it.
  if (!keepStored) accountStore.set('active', null);
  setCompose(false);
}
// A terminal that took over a conversation offers the way back to it.
function updateTerminalLink(session) {
  const linked = session?.linkedChat && state.sessions.find(item => item.id === session.linkedChat);
  $('#terminal-back-chat').classList.toggle('hidden', !linked);
  $('#close-session span').textContent = linked ? '结束并交回网页' : '结束会话';
}
function activate(id) {
  const session = state.sessions.find(item => item.id === id);
  if (!session) return;
  state.active = id; accountStore.set('active', id); openTab(id); state.generation++;
  clearTimeout(state.reconnectTimer); state.socket?.close(); state.socket = null;
  if (isChat(session)) {
    // Structured chat: the native terminal stays untouched in the background.
    $('#terminal-panel').classList.add('hidden'); setCompose(false);
    $('#active-title').textContent = session.name; $('#sidebar').classList.remove('open');
    renderSessions(); ChatUI.open(session); return;
  }
  ChatUI.close(); $('#terminal-panel').classList.remove('hidden');
  $('#empty-state').classList.add('hidden');
  for (const name of ['terminal-toolbar', 'terminal-frame', 'terminal-keys']) $('#' + name).classList.remove('hidden');
  $('#active-title').textContent = session.name;
  $('#terminal-kind').textContent = session.kind === 'shell' ? 'SHELL TERMINAL' : 'CLAUDE CODE';
  $('#terminal-toolbar').dataset.kind = session.kind === 'shell' ? 'shell' : 'claude';
  updateTerminalLink(session);
  $('#sidebar').classList.remove('open');
  terminal.reset(); renderSessions(); fit();
  if (!session.available) {
    connection('已停止');
    terminal.writeln('\r\n  这个终端进程已停止。\r\n\r\n  点击「恢复历史」打开 Claude 保存的对话，或创建新的 Shell 终端。\r\n');
    return;
  }
  connectTerminal(id, state.generation);
}
function connectTerminal(id, generation) {
  connection('连接中…', 'accent');
  fitAddon.fit();
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${protocol}//${location.host}/ws?session=${encodeURIComponent(id)}&cols=${terminal.cols}&rows=${terminal.rows}`);
  state.socket = ws;
  ws.addEventListener('message', event => {
    if (generation !== state.generation) return;
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'output') terminal.write(data.data);
      if (data.type === 'ready') { connection('已连接', 'green'); terminal.focus(); fit(); }
      if (data.type === 'exit') { connection('已断开'); refreshSessions().catch(() => {}); }
    } catch { toast('收到无法识别的终端消息。'); }
  });
  ws.addEventListener('close', event => {
    if (generation !== state.generation || !state.authenticated) return;
    connection('已断开');
    if (event.code !== 1000 && event.code !== 1008) {
      state.reconnectTimer = setTimeout(() => { if (generation === state.generation) connectTerminal(id, generation); }, 2000);
    }
  });
  ws.addEventListener('error', () => connection('连接异常'));
}
function newConversation() {
  if (!ChatUI.available) return openNewSession('claude');
  showEmpty(); if (isMobile()) $('#sidebar').classList.remove('open'); ChatUI.focus();
}
function openNewSession(kind = 'claude') {
  if (kind === 'chat' && !ChatUI.available) kind = 'claude';
  $('#session-kind').value = kind; $('#session-name').value = ''; $('#session-directory').value = state.directory;
  $('#new-session-dialog').showModal(); $('#session-name').focus();
}
// Commands that need Claude Code's terminal UI (e.g. /config, /plugin): open a native Claude terminal and type it in.
async function openTerminalCommand(command) {
  try {
    const session = await createSession('claude', 'Claude · ' + command, state.directory);
    for (let i = 0; i < 50 && !(state.active === session.id && state.socket?.readyState === WebSocket.OPEN); i++) await new Promise(resolve => setTimeout(resolve, 200));
    await new Promise(resolve => setTimeout(resolve, 2500));   // let Claude Code draw its prompt first
    if (state.active === session.id) { send(command); send('\r'); toast(`已在新的终端里打开 ${command}。`); }
  } catch (error) { toast(error.message); }
}
window.openTerminalCommand = openTerminalCommand;
async function createSession(kind, name, directory) {
  const session = await api('/api/sessions', { method: 'POST', json: { kind, name, directory: directory || '' } });
  await refreshSessions(); activate(session.id); return session;
}
async function refreshFiles(directory) {
  if (typeof directory === 'string') filesDirectoryRequested = directory;
  else directory = filesDirectoryRequested ?? state.directory;
  const sequence = ++filesRefreshSeq, authEpoch = state.authEpoch, account = currentAccount;
  const live = () => state.authenticated && authEpoch === state.authEpoch && account === currentAccount && sequence === filesRefreshSeq;
  let data;
  try { data = await api('/api/files?path=' + encodeURIComponent(directory)); }
  catch (error) { if (live()) throw error; return; }
  if (!live()) return;
  state.directory = directory; state.files = data.entries;
  $('#directory-path').textContent = directory ? '/ ' + directory : '';
  $('#directory-path').title = '/workspace/' + directory;
  $('#parent-directory').disabled = !directory;
  $('#workspace-status').textContent = '/workspace' + (directory ? '/' + directory : '');
  $('#workspace-location').textContent = '/workspace' + (directory ? '/' + directory : '');
  renderFiles();
  if (data.truncated) toast('当前目录仅显示前 2000 个项目，可在终端中查看全部文件。');
}
function renderFiles() {
  const focused = document.activeElement?.closest('#file-list .file-row');
  const focusPath = focused?.dataset.path;
  const focusMore = Boolean(focused && document.activeElement.closest('.file-more'));
  FilesUI.prune();
  const query = $('#file-filter').value.toLocaleLowerCase();
  const files = state.files.filter(file => file.name.toLocaleLowerCase().includes(query));
  const list = $('#file-list'); list.replaceChildren();
  if (!files.length) list.append(element('p', 'session-empty', query ? '没有匹配的文件。' : '空文件夹 · 拖入文件或点击 ↑ 上传 · 右键可粘贴'));
  for (const file of files) {
    const relative = relativeJoin(state.directory, file.name);
    // Row = the item (click opens; Ctrl/⌘/Shift click selects) + a ⋯ button; right click / long press: FilesUI menu.
    const row = element('div', 'file-row'); row.dataset.path = relative; row.dataset.type = file.type;
    const button = element('button', `file-item ${file.type}` + (relative === state.editorPath ? ' active' : ''));
    button.title = file.name;
    const glyph = element('span', 'file-glyph'); glyph.append(icon(file.type === 'directory' ? 'folder' : file.type === 'link' ? 'external' : 'file'));
    button.append(glyph, element('span', 'file-name', file.name));
    button.addEventListener('click', event => {
      if (FilesUI.click(event, relative)) return;
      if (file.type === 'directory') { $('#file-filter').value = ''; refreshFiles(relative).catch(error => toast(error.message)); }
      else openFile(relative).catch(error => toast(error.message));
    });
    const more = element('button', 'icon-button file-more'); more.type = 'button'; more.title = '更多操作'; more.setAttribute('aria-label', `${file.name} 的更多操作`); more.append(icon('more'));
    row.append(button, more); FilesUI.bindRow(row, relative);
    list.append(row);
  }
  FilesUI.paint();
  // Opening a file and refreshing its list must keep keyboard shortcuts on the focused row.
  if (focusPath) {
    const row = [...list.querySelectorAll('.file-row')].find(row => row.dataset.path === focusPath);
    row?.querySelector(focusMore ? '.file-more' : '.file-item')?.focus({ preventScroll: true });
  }
}
function editorDirty() { return state.editorPath !== null && $('#editor').value !== state.editorOriginal; }
async function closeEditor() {
  if (editorDirty() && !await uiConfirm('文件有未保存的修改。关闭编辑器并放弃这些修改？')) return false;
  state.editorPath = null; $('#editor-panel').classList.add('hidden'); renderFiles(); fit(); return true;
}
async function openFile(relative) {
  if (editorDirty() && !await uiConfirm('当前文件有未保存的修改。放弃修改并打开另一个文件？')) return;
  let data;
  try { data = await api('/api/file?path=' + encodeURIComponent(relative)); }
  catch (error) {
    if ([413, 415].includes(error.status) && await uiConfirm(error.message + '\n\n现在下载这个文件？')) download(relative);
    else throw error;
    return;
  }
  state.editorPath = relative; state.editorOriginal = data.content;
  $('#editor').value = data.content; $('#editor-filename').textContent = relative.split('/').pop();
  $('#editor-path').textContent = '/workspace/' + relative; $('#editor-path').title = '/workspace/' + relative;
  $('#editor-dirty').textContent = ''; $('#editor-panel').classList.remove('hidden'); renderFiles(); fit();
  if (isMobile()) $('#sidebar').classList.remove('open');
}
async function saveFile() {
  if (!state.editorPath) return;
  const content = $('#editor').value;
  await api('/api/file?overwrite=1&path=' + encodeURIComponent(state.editorPath), { method: 'PUT', body: content, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  state.editorOriginal = content; $('#editor-dirty').textContent = ''; toast('文件已保存。');
}
function download(relative) { const anchor = element('a'); anchor.href = '/api/file?download=1&path=' + encodeURIComponent(relative); anchor.download = relative.split('/').pop(); anchor.click(); }
let exportedFile = null, exportBusy = false;
function openFileExport() {
  $('#file-export-dialog').showModal(); $('#file-export-source').focus();
}
async function showExports() {
  try {
    await refreshFiles('exports'); selectSidebarView('files');
    if (isMobile()) $('#sidebar').classList.add('open');
  } catch (error) {
    if (error.status === 404) toast('还没有导出文件，先点击“按路径导出文件”。'); else toast(error.message);
  }
}
for (const id of ['open-file-export', 'export-file-shortcut']) $('#' + id).addEventListener('click', openFileExport);
$('#open-exports').addEventListener('click', showExports);
$('#file-export-close').addEventListener('click', () => { if (!exportBusy) $('#file-export-dialog').close(); });
$('#file-export-dialog').addEventListener('cancel', event => { if (exportBusy) event.preventDefault(); });
$('#file-export-source').addEventListener('input', () => { exportedFile = null; $('#file-export-result').classList.add('hidden'); $('#file-export-status').textContent = ''; });
$('#file-export-show').addEventListener('click', () => { $('#file-export-dialog').close(); showExports(); });
$('#file-export-download').addEventListener('click', () => { if (exportedFile) download(exportedFile.path); });
$('#file-export-form').addEventListener('submit', async event => {
  event.preventDefault(); if (exportBusy) return;
  let source = $('#file-export-source').value.trim();
  if (/^[`'"].*[`'"]$/.test(source) && source[0] === source.at(-1)) source = source.slice(1, -1);
  if (!source) return $('#file-export-source').focus();
  const shouldDownload = event.submitter?.value !== 'save';
  exportBusy = true; exportedFile = null;
  $('#file-export-result').classList.add('hidden'); $('#file-export-status').classList.remove('error');
  $('#file-export-status').textContent = '正在保存文件，请保持此页面打开…';
  for (const id of ['file-export-source', 'file-export-save', 'file-export-submit', 'file-export-close']) $('#' + id).disabled = true;
  try {
    const [{ runFileExport }, response] = await Promise.all([import('/export-job.js'), fetch('/export-file.py', { cache: 'no-store' })]);
    if (!response.ok) throw new Error('导出工具加载失败，请刷新页面后重试。');
    exportedFile = await runFileExport({ api, source, script: await response.text(), socketURL: `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws` });
    $('#file-export-saved-path').textContent = '/workspace/' + exportedFile.path;
    $('#file-export-result').classList.remove('hidden');
    $('#file-export-status').textContent = `已保存 ${exportedFile.size.toLocaleString()} 字节。${shouldDownload ? '已发起浏览器下载；若未弹出，请点击“再次下载”。' : '以后可从“已导出文件”中下载。'}`;
    if (shouldDownload) download(exportedFile.path);
    await refreshSessions().catch(() => {});
  } catch (error) {
    $('#file-export-status').classList.add('error'); $('#file-export-status').textContent = error.message;
  } finally {
    exportBusy = false;
    for (const id of ['file-export-source', 'file-export-save', 'file-export-submit', 'file-export-close']) $('#' + id).disabled = false;
  }
});
async function uploadFiles(files, insertPath = false) {
  const directory = state.directory;
  for (const file of files) {
    const name = file.name || `image-${Date.now()}.png`;
    if (file.size > 50 * 1024 * 1024) { toast(`${name} 超过 50 MB，请通过其他方式传输。`); continue; }
    const relative = relativeJoin(directory, name);
    toast(`正在上传 ${name}…`);
    try {
      try { await api('/api/file?path=' + encodeURIComponent(relative), { method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' } }); }
      catch (error) {
        if (error.status !== 409) throw error;
        if (!await uiConfirm(`${relative} 已存在，覆盖服务器上的这个文件？`)) continue;
        await api('/api/file?overwrite=1&path=' + encodeURIComponent(relative), { method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
      }
      if (insertPath && state.socket?.readyState === WebSocket.OPEN) terminal.paste(shellQuote('/workspace/' + relative) + ' ');
      toast(`已上传 ${name}${insertPath ? '，路径已插入终端。' : '。'}`);
    } catch (error) { toast(error.message); }
  }
  await refreshFiles(); terminal?.focus();
}
async function startApp() {
  if (shownAccount && shownAccount !== currentAccount) clearAccountView();
  shownAccount = currentAccount;
  const authEpoch = ++state.authEpoch;
  const account = currentAccount;
  const live = () => state.authenticated && authEpoch === state.authEpoch && account === currentAccount;
  state.authenticated = true; $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  $('#current-account').textContent = currentAccount || 'account';
  $('#account-avatar').textContent = (currentAccount || 'account').slice(0, 1).toUpperCase();
  selectSidebarView(state.sidebarView, false);
  const info = await api('/api/info');
  if (!live()) return;
  state.role = info.role === 'owner' ? 'owner' : 'member';
  try { const browserUrl = new URL(info.remoteBrowserUrl || '', location.href); state.remoteBrowserUrl = ['http:', 'https:'].includes(browserUrl.protocol) && info.remoteBrowserUrl ? browserUrl.href : ''; } catch { state.remoteBrowserUrl = ''; }
  state.canUseRemoteBrowser = state.role === 'owner' && Boolean(state.remoteBrowserUrl);
  $('#open-login-browser').classList.toggle('hidden', !state.canUseRemoteBrowser);
  $('#browser-dialog-open').href = state.remoteBrowserUrl || '#';
  const isProxy = info.network === 'proxy';
  const isDemo = info.network === 'simulated';
  $('#network-label').textContent = isProxy ? '代理出口' : isDemo ? '本地演示' : '离线环境';
  $('#network-dot').className = 'dot ' + (isProxy ? 'green' : 'muted');
  $('.offline-banner').classList.toggle('hidden', isProxy || isDemo);
  if (!terminal) initTerminal();
  state.tabs = accountStore.get('tabs', []);
  await Promise.all([refreshSessions(), refreshFiles(), ChatUI.init(account || 'anonymous')]);
  if (!live()) return;
  connectEvents(); SettingsUI.start(); NasUI.start();
  // Refresh returns to the conversation that was open, with its draft.
  const prior = accountStore.get('active');
  if (state.sessions.some(session => session.id === prior)) activate(prior); else showEmpty();
}

$('#login-form').addEventListener('submit', async event => {
  event.preventDefault(); $('#login-submit').disabled = true; $('#login-error').textContent = '';
  try {
    const account = $('#account-name').value.trim();
    const data = await api('/api/login', { method: 'POST', json: { account, key: $('#access-key').value.trim() } });
    currentAccount = data.account || account;
    $('#access-key').value = ''; await startApp();
  }
  catch (error) { $('#login-error').textContent = error.message; }
  finally { $('#login-submit').disabled = false; }
});
ChatUI.setup();
SettingsUI.setup();
FilesUI.setup();
NasUI.setup();
$('#new-session').addEventListener('click', newConversation);
$('#empty-new-claude').addEventListener('click', () => openNewSession('claude'));
for (const id of ['new-shell', 'empty-new-shell']) $('#' + id).addEventListener('click', () => createSession('shell', 'Shell', state.directory).catch(error => toast(error.message)));
$('#resume-claude').addEventListener('click', () => { if (ChatUI.available) ChatUI.openHistory(); else createSession('resume', '恢复 Claude', state.directory).catch(error => toast(error.message)); });
$('#new-session-form').addEventListener('submit', async event => {
  event.preventDefault(); $('#create-session-submit').disabled = true;
  try {
    if ($('#session-kind').value === 'chat') {
      $('#new-session-dialog').close(); newConversation();
      ChatUI.prepareNew({ project: $('#session-directory').value.trim().replace(/^\/+|\/+$/g, ''), name: $('#session-name').value });
      toast('写下第一条消息后才会创建对话。');
      return;
    }
    await createSession($('#session-kind').value, $('#session-name').value, $('#session-directory').value); $('#new-session-dialog').close();
  }
  catch (error) { toast(error.message); }
  finally { $('#create-session-submit').disabled = false; }
});
for (const button of document.querySelectorAll('[data-close-dialog]')) button.addEventListener('click', () => button.closest('dialog').close());
for (const id of ['help-button', 'help-shortcut']) $('#' + id).addEventListener('click', () => $('#help-dialog').showModal());
$('#control-keys-button').addEventListener('click', () => $('#control-keys-dialog').showModal());
for (let code = 1; code <= 26; code++) {
  const button = element('button', 'secondary', 'Ctrl ' + String.fromCharCode(64 + code));
  button.addEventListener('click', () => { send(String.fromCharCode(code)); $('#control-keys-dialog').close(); terminal.focus(); });
  $('#control-key-grid').append(button);
}
for (const button of document.querySelectorAll('[data-extra-key]')) button.addEventListener('click', () => {
  const values = { shiftTab: '\x1b[Z', altP: '\x1bp', altT: '\x1bt', altO: '\x1bo', sendQueued: '\x18\x13', stopAgents: '\x18\x0b' };
  send(values[button.dataset.extraKey]); $('#control-keys-dialog').close(); terminal.focus();
});
$('#refresh-sessions').addEventListener('click', () => refreshSessions().catch(error => toast(error.message)));
$('#rename-session').addEventListener('click', async () => {
  const active = state.sessions.find(session => session.id === state.active); if (!active) return;
  const name = await uiPrompt('会话名称', active.name); if (!name?.trim()) return;
  try { await api('/api/sessions/' + active.id, { method: 'PATCH', json: { name: name.trim() } }); await refreshSessions(); }
  catch (error) { toast(error.message); }
});
$('#close-session').addEventListener('click', async () => {
  const active = state.sessions.find(session => session.id === state.active); if (!active) return;
  const linked = active.linkedChat && state.sessions.find(session => session.id === active.linkedChat);
  const message = linked ? `结束这个终端，把「${linked.name}」交回网页对话？\n\n终端里的 Claude 会被结束，并等待它完全退出后，网页才会继续写入这段对话。`
    : `结束「${active.name}」？\n\n这个终端中的运行任务将被终止。项目文件和 Claude 历史对话会保留。`;
  if (!await uiConfirm(message)) return;
  try {
    state.generation++; state.socket?.close(); await api('/api/sessions/' + active.id, { method: 'DELETE' });
    closeTab(active.id); await refreshSessions();
    if (linked) activate(linked.id); else if (state.active === active.id) showEmpty();
  } catch (error) { toast(error.message); }
});
$('#terminal-back-chat').addEventListener('click', () => { const active = state.sessions.find(session => session.id === state.active); if (active?.linkedChat) activate(active.linkedChat); });
for (const id of ['delete-chat-keep', 'delete-chat-purge', 'delete-chat-ack']) $('#' + id).addEventListener('change', updateDeleteDialog);
$('#delete-chat-form').addEventListener('submit', event => { event.preventDefault(); submitDeleteDialog(); });
document.addEventListener('mousedown', event => { if (!$('#item-menu').contains(event.target) && !event.target.closest('.session-more, .file-more')) closeItemMenu(); });
window.addEventListener('blur', closeItemMenu); window.addEventListener('resize', closeItemMenu);
document.addEventListener('scroll', event => { if (!$('#item-menu').contains(event.target)) closeItemMenu(); }, true);
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('#item-menu').classList.contains('hidden')) { closeItemMenu(); } });
window.addEventListener('chat-status', () => scheduleRenderSessions());
$('#reconnect-terminal').addEventListener('click', () => state.active && activate(state.active));
$('#copy-selection').addEventListener('click', () => {
  if (!terminal.hasSelection()) return toast('先按住 Shift 拖动选择终端内容。');
  navigator.clipboard.writeText(terminal.getSelection()).then(() => toast('已复制。')).catch(() => toast('请使用浏览器复制菜单。'));
});
$('#export-transcript').addEventListener('click', () => {
  if (!state.active) return;
  const anchor = element('a'); anchor.href = '/api/sessions/' + state.active + '/transcript'; anchor.download = 'terminal.txt'; anchor.click();
});
for (const [id, amount] of [['font-smaller', -1], ['font-larger', 1]]) $('#' + id).addEventListener('click', () => {
  state.fontSize = Math.max(10, Math.min(24, state.fontSize + amount)); terminal.options.fontSize = state.fontSize; localStorage.setItem('cw-font', state.fontSize); fit();
});
for (const button of document.querySelectorAll('[data-key]')) button.addEventListener('click', () => { send(controls[button.dataset.key]); terminal.focus(); });
$('#dismiss-offline').addEventListener('click', () => { $('.offline-banner').classList.add('hidden'); fit(); });
$('#toggle-sidebar').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
$('#collapse-sidebar').addEventListener('click', () => setSidebarCollapsed(!$('#app').classList.contains('sidebar-collapsed')));
if (localStorage.getItem('cw-sidebar-collapsed') === '1') setSidebarCollapsed(true);
$('#sidebar-backdrop').addEventListener('click', () => $('#sidebar').classList.remove('open'));
$('#refresh-files').addEventListener('click', () => refreshFiles().catch(error => toast(error.message)));
$('#file-filter').addEventListener('input', renderFiles);
$('#parent-directory').addEventListener('click', () => { $('#file-filter').value = ''; refreshFiles(state.directory.split('/').slice(0, -1).join('/')).catch(error => toast(error.message)); });
$('#home-directory').addEventListener('click', () => { $('#file-filter').value = ''; refreshFiles('').catch(error => toast(error.message)); });
$('#upload-button').addEventListener('click', () => $('#file-upload').click());
$('#file-upload').addEventListener('change', event => { uploadFiles([...event.target.files]).catch(error => toast(error.message)); event.target.value = ''; });
$('#new-folder').addEventListener('click', async () => {
  const name = await uiPrompt('新文件夹名称'); if (!name?.trim()) return;
  try { await api('/api/folders', { method: 'POST', json: { path: relativeJoin(state.directory, name.trim()) } }); await refreshFiles(); }
  catch (error) { toast(error.message); }
});
$('#new-file').addEventListener('click', async () => {
  const name = await uiPrompt('新文件名称'); if (!name?.trim()) return;
  const relative = relativeJoin(state.directory, name.trim());
  try { await api('/api/file?path=' + encodeURIComponent(relative), { method: 'PUT', body: '' }); await refreshFiles(); await openFile(relative); }
  catch (error) { toast(error.message); }
});
$('#close-editor').addEventListener('click', closeEditor);
$('#editor').addEventListener('input', () => { $('#editor-dirty').textContent = editorDirty() ? '未保存' : ''; });
$('#editor').addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); saveFile().catch(error => toast(error.message)); }
  if (event.key === 'Tab') { event.preventDefault(); const field = event.target; field.setRangeText('  ', field.selectionStart, field.selectionEnd, 'end'); field.dispatchEvent(new Event('input')); }
});
$('#save-file').addEventListener('click', () => saveFile().catch(error => toast(error.message)));
$('#download-file').addEventListener('click', () => state.editorPath && download(state.editorPath));
$('#insert-file-path').addEventListener('click', () => {
  if (!state.editorPath || !state.active) return toast('请先连接一个终端会话。');
  terminal.paste(shellQuote('/workspace/' + state.editorPath) + ' '); terminal.focus();
});
// Same as the files list: to the 回收站, restorable.
$('#delete-file').addEventListener('click', async () => {
  const relative = state.editorPath, authEpoch = state.authEpoch;
  const live = () => state.authenticated && authEpoch === state.authEpoch && state.editorPath === relative;
  if (!relative || !await uiConfirm(`把「${relative}」移到回收站？可以在回收站里还原。` + (editorDirty() ? '\n\n没保存的修改会被放弃。' : '')) || !live()) return;
  try {
    const result = await api('/api/files/trash', { method: 'POST', json: { paths: [relative] } });
    if (!live()) return;
    if (result.failed.length) throw new Error(result.failed[0].error);
    state.editorOriginal = $('#editor').value; await closeEditor();
    if (!state.authenticated || authEpoch !== state.authEpoch) return;
    await refreshFiles(); if (state.authenticated && authEpoch === state.authEpoch) toast('已移到回收站。');
  } catch (error) { if (state.authenticated && authEpoch === state.authEpoch) toast(error.message); }
});
$('#logout').addEventListener('click', async () => {
  if (editorDirty() && !await uiConfirm('文件尚未保存，退出并放弃这些编辑？')) return;
  try { await api('/api/logout', { method: 'POST', json: {} }); closeEvents(); clearAccountView(); shownAccount = ''; showLogin(); } catch (error) { toast(error.message); }
});
let dragDepth = 0;
$('#terminal-panel').addEventListener('dragenter', event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); dragDepth++; $('#drop-overlay').classList.remove('hidden'); } });
$('#terminal-panel').addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
$('#terminal-panel').addEventListener('dragleave', event => { if (event.dataTransfer.types.includes('Files') && --dragDepth <= 0) { dragDepth = 0; $('#drop-overlay').classList.add('hidden'); } });
$('#terminal-panel').addEventListener('drop', event => { event.preventDefault(); dragDepth = 0; $('#drop-overlay').classList.add('hidden'); if (event.chatHandled) return; uploadFiles([...event.dataTransfer.files], true).catch(error => toast(error.message)); });
document.addEventListener('paste', event => {
  if (!state.authenticated || !$('#terminal-panel').contains(event.target) || event.target.closest?.('#composer')) return;
  const images = [...(event.clipboardData?.files || [])].filter(file => file.type.startsWith('image/'));
  if (!images.length) return;
  event.preventDefault(); event.stopImmediatePropagation();
  uploadFiles(images.map(file => new File([file], `image-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.${file.type.split('/')[1].replace('jpeg', 'jpg')}`, { type: file.type })), true).catch(error => toast(error.message));
}, true);
$('#action-form').addEventListener('submit', event => { event.preventDefault(); finishAction(actionIsPrompt ? $('#action-value').value : true); });
$('#action-cancel').addEventListener('click', () => finishAction(actionIsPrompt ? null : false));
$('#action-close').addEventListener('click', () => finishAction(actionIsPrompt ? null : false));
$('#action-dialog').addEventListener('cancel', event => { event.preventDefault(); finishAction(actionIsPrompt ? null : false); });

// Workbench navigation only changes the view; tmux sessions keep running.
for (const button of document.querySelectorAll('[data-sidebar-view]')) button.addEventListener('click', () => selectSidebarView(button.dataset.sidebarView));
$('#session-filter').addEventListener('input', renderSessions);
for (const button of document.querySelectorAll('[data-session-filter]')) button.addEventListener('click', () => { state.sessionFilter = button.dataset.sessionFilter; renderSessions(); });
// v1.6.0: the top bar's 对话 / 终端 / Shell / 文件 switch was removed — the sidebar has the same entries
// (会话 list, 新建对话, 终端, 项目文件), and 新建会话 (+) / 快速操作 still create Claude or Shell terminals.
$('#new-tab-session').addEventListener('click', () => openNewSession(ChatUI.available ? 'chat' : 'claude'));
$('#session-tabs').addEventListener('keydown', event => {
  const tabs = [...$('#session-tabs').querySelectorAll('[role=tab]')];
  const current = tabs.indexOf(event.target);
  if (current < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next].click(); $('#session-tabs').querySelectorAll('[role=tab]')[next]?.focus();
});
for (const button of document.querySelectorAll('[data-starter]')) button.addEventListener('click', () => {
  if (ChatUI.available) return ChatUI.prefill(button.dataset.starter);
  openNewSession('claude'); $('#session-name').value = button.querySelector('strong').textContent;
});
$('#empty-resume').addEventListener('click', () => createSession('resume', '恢复 Claude', state.directory).catch(error => toast(error.message)));
$('#rail-help').addEventListener('click', () => $('#help-dialog').showModal());
$('#open-login-browser').addEventListener('click', () => showBrowserDialog());
$('#copy-browser-auth-link').addEventListener('click', () => navigator.clipboard.writeText($('#browser-auth-url').value).then(() => toast('授权链接已复制。')).catch(() => { $('#browser-auth-url').focus(); $('#browser-auth-url').select(); toast('请选择并复制链接。'); }));
$('#browser-dialog').addEventListener('close', () => { $('#browser-auth-url').value = ''; $('#browser-auth-link-row').classList.add('hidden'); });
$('#toggle-compose').addEventListener('click', () => setCompose($('#compose-panel').classList.contains('hidden')));
$('#close-compose').addEventListener('click', () => { setCompose(false); terminal?.focus(); });
$('#compose-input').addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); $('#compose-panel').requestSubmit(); } });
$('#compose-panel').addEventListener('submit', event => {
  event.preventDefault();
  const value = $('#compose-input').value;
  if (!value.trim()) return;
  if (state.socket?.readyState !== WebSocket.OPEN) return toast('请先连接一个终端会话。');
  terminal.paste(value); send(controls.enter); $('#compose-input').value = ''; terminal.focus();
});
let commandItems = [], commandIndex = 0;
function renderCommands() {
  const query = $('#command-search').value.trim().toLocaleLowerCase();
  const actions = [
    ...(ChatUI.available ? [{ name: '新建对话', icon: 'message-plus', group: '对话', run: newConversation }, { name: '继续历史对话', icon: 'history', group: '对话', run: () => ChatUI.openHistory() }] : []),
    { name: '新建 Claude 终端会话', icon: 'spark', group: '终端', run: () => openNewSession('claude') },
    { name: '打开 Shell 终端', icon: 'terminal', group: '终端', run: () => createSession('shell', 'Shell', state.directory) },
    { name: '恢复 Claude 历史对话', icon: 'history', group: '会话', run: () => createSession('resume', '恢复 Claude', state.directory) },
    { name: '浏览项目文件', icon: 'folder', group: '文件', run: () => { selectSidebarView('files'); $('#file-filter').focus(); } },
    { name: '按路径导出容器文件', icon: 'download', group: '文件', run: openFileExport },
    { name: '查看已导出文件', icon: 'external', group: '文件', run: showExports },
    { name: '查找会话', icon: 'search', group: '会话', run: () => { selectSidebarView('sessions'); $('#session-filter').focus(); } },
    { name: '设置', icon: 'settings', group: '设置', run: () => SettingsUI.open('general') },
    { name: '查看用量', icon: 'gauge', group: '设置', run: () => SettingsUI.open('usage') },
    { name: 'Claude Code 设置（模型、思考强度、权限…）', icon: 'spark', group: '设置', run: () => SettingsUI.open('claude') },
    { name: '同步到 NAS', icon: 'server', group: '文件', run: () => NasUI.open() },
    { name: '操作与快捷键', icon: 'help', group: '帮助', run: () => $('#help-dialog').showModal() },
  ];
  if (state.canUseRemoteBrowser) actions.push({ name: '打开远程登录浏览器', icon: 'globe', group: '浏览器', run: () => showBrowserDialog() });
  for (const session of state.sessions.filter(item => !item.linkedChat)) actions.push({ name: session.name, icon: sessionGlyph(session), group: session.archived ? '已归档对话' : '切换会话', run: () => activate(session.id) });
  commandItems = actions.filter(item => `${item.name} ${item.group}`.toLocaleLowerCase().includes(query)).slice(0, 30); commandIndex = 0;
  const results = $('#command-results'); results.replaceChildren();
  if (!commandItems.length) results.append(element('p', 'session-empty', '没有匹配的操作或会话。'));
  commandItems.forEach((item, index) => {
    const button = element('button', 'command-action' + (index === 0 ? ' selected' : ''));
    const glyph = element('span'); glyph.append(icon(item.icon));
    button.append(glyph, document.createTextNode(item.name), element('small', '', item.group));
    button.addEventListener('click', () => { $('#command-dialog').close(); Promise.resolve().then(item.run).catch(error => toast(error.message)); });
    results.append(button);
  });
}
function openCommands() { if (!state.authenticated) return; $('#command-search').value = ''; renderCommands(); $('#command-dialog').showModal(); $('#command-search').focus(); }
$('#open-command-palette').addEventListener('click', openCommands);
$('#command-search').addEventListener('input', renderCommands);
$('#command-search').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); $('#command-results').children[commandIndex]?.click(); }
  if (['ArrowUp', 'ArrowDown'].includes(event.key) && commandItems.length) {
    event.preventDefault(); commandIndex = (commandIndex + (event.key === 'ArrowDown' ? 1 : -1) + commandItems.length) % commandItems.length;
    [...$('#command-results').children].forEach((node, index) => node.classList.toggle('selected', index === commandIndex));
    $('#command-results').children[commandIndex].scrollIntoView({ block: 'nearest' });
  }
});
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === 'KeyP' && state.authenticated) {
    event.preventDefault();
    if ($('#command-dialog').open) $('#command-dialog').close(); else if (!document.querySelector('dialog[open]')) openCommands();
  }
});
window.addEventListener('beforeunload', event => { if (editorDirty()) { event.preventDefault(); event.returnValue = ''; } });
setInterval(() => { if (state.authenticated && !document.hidden) refreshSessions().catch(() => {}); }, 8000);
api('/api/auth').then(data => { currentAccount = data.account || ''; return data.authenticated ? startApp() : showLogin(); }).catch(error => { $('#login-error').textContent = '连接工作区失败：' + error.message; });
