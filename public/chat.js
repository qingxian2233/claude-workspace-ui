'use strict';
/* Structured chat for Claude Workspace — desktop-style conversation control.
   Protocol: docs/CHAT_API.md (protocol 2). Transport: WebSocket /ws?chat=<id>&epoch=…&after=…
   (kept under /ws so the account gateway needs no change).

   Model (docs/SESSION_MODEL.md): each conversation has its own cached view — thread DOM, tool
   cards, pending confirmations, draft, attachments, scroll position, outbox and event cursor.
   Only the visible conversation holds a socket; the backend keeps working without it, and on
   return the view continues from its cursor (missed events are replayed, nothing is resent).
   app.js globals (api, toast, state, icon, element, activate, refreshSessions, connection,
   createSession, isMobile, showEmpty, uiConfirm, uiPrompt, setCompose, $) are used at call time. */
const ChatUI = (() => {
  const q = selector => document.querySelector(selector);
  const ATTACH_DIR = '.chat-attachments';
  const MAX_ATTACHMENT = 50 * 1024 * 1024;
  const MAX_ATTACHMENTS = 10;
  const ACK_TIMEOUT = 20000;
  const PERMISSION_MODES = [
    { value: 'default', label: '每次询问', hint: '运行命令、修改文件前先请你确认' },
    { value: 'acceptEdits', label: '自动接受编辑', hint: '文件编辑直接通过，命令等操作仍会询问' },
    { value: 'plan', label: '只做规划', hint: '只阅读与规划，不修改文件、不执行命令' },
    { value: 'auto', label: '自动判断', hint: '由 Claude Code 的分类器判断是否需要确认' },
    { value: 'dontAsk', label: '不询问', hint: '未预先允许的操作一律拒绝，不弹出确认' },
  ];
  // Chinese glosses for common built-in commands. The list itself always comes from the environment.
  const GLOSS = { goal: '设定目标：持续工作直到条件满足', compact: '压缩对话上下文', clear: '清空上下文，开始新话题', context: '查看上下文占用',
    usage: '查看订阅用量', model: '切换模型', effort: '调整思考强度', init: '为项目生成 CLAUDE.md', 'security-review': '审查当前改动的安全问题',
    'code-review': '审查当前改动', simplify: '简化并清理改动', recap: '总结当前进展', agents: '管理子代理', mcp: '管理 MCP 服务器',
    'reload-plugins': '重新加载插件', 'reload-skills': '重新加载技能', rename: '重命名会话', config: '打开设置', doctor: '检查安装状态', insights: '会话洞察' };
  const ARG_HINTS = { goal: '<完成条件> 或 clear' };
  // Terminal commands that open a dialog there; here they open the matching window (settings.js).
  const WINDOW_COMMANDS = {
    context: () => SettingsUI.openPanel('context'), memory: () => SettingsUI.openPanel('memory'), mcp: () => SettingsUI.openPanel('mcp'),
    permissions: () => SettingsUI.openPanel('permissions'), skills: () => SettingsUI.openPanel('skills'), hooks: () => SettingsUI.openPanel('hooks'),
    agents: () => SettingsUI.openPanel('agents'), status: () => SettingsUI.openPanel('status'), cost: () => SettingsUI.openPanel('cost'),
    config: () => SettingsUI.open('config'), usage: () => SettingsUI.open('usage'), model: () => SettingsUI.open('claude'), effort: () => SettingsUI.open('claude'),
  };
  const WINDOW_LABELS = { context: '上下文占用', memory: '记忆与指令文件', mcp: 'MCP 服务器', permissions: '权限规则', skills: '技能', hooks: 'Hooks', agents: '子代理',
    status: '状态', cost: '本次对话的费用', config: 'Claude Code 配置', usage: '用量', model: '模型与思考强度', effort: '模型与思考强度' };
  const chat = {
    caps: null, available: false, unavailableReason: '', catalog: null, account: '',
    menu: null, commandItems: [], commandIndex: 0, transcripts: [],
    // Settings chosen on the welcome page before the conversation exists (sent on creation).
    // permissionMode is only the user's explicit choice (permissionModeChosen); otherwise nothing is sent
    // and the server uses the default in force in the conversation's folder.
    draftSettings: { project: '', model: '', permissionMode: null, name: '' },
    // That folder's default, for display only: { directory, mode, state: 'loading' | 'ok' | 'error' }.
    draftDefault: null, creating: null,
  };
  const convs = new Map();            // conversation id → cached view
  const NEW = blankHolder('new');     // the welcome composer's own draft and attachments
  let V = null;                       // the conversation currently on screen (owns composer, banners, scroll)
  let C = null;                       // render target: V, or a cached view while its events are applied
  let pendingRender = new Set(); let frame = 0; let saveTimer = 0;
  const els = {};
  const h = (tag, className, text) => element(tag, className, text);
  const holder = () => V || NEW;

  /* ───────── account-scoped browser storage ───────── */
  // The gateway serves every account from one origin, so keys carry the account name.
  const storeKey = name => `cw:${chat.account || 'default'}:${name}`;
  function load(name, fallback) { if (!chat.account) return fallback; try { const raw = localStorage.getItem(storeKey(name)); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; } }
  function save(name, value) { if (!chat.account) return; try { if (value === undefined) localStorage.removeItem(storeKey(name)); else localStorage.setItem(storeKey(name), JSON.stringify(value)); } catch { /* quota */ } }

  function blankHolder(id) { return { id, draft: '', attachments: [], uploading: 0 }; }
  function convFor(session) {
    let conv = convs.get(session.id);
    if (!conv) {
      const el = h('div', 'thread-view'); el.dataset.conversation = session.id;
      conv = { ...blankHolder(session.id), session, el, socket: null, gen: 0, epoch: '', cursor: 0, synced: false, retry: 0, retryTimer: 0,
        stream: null, msgBlocks: new Map(), tools: new Map(), permissions: new Map(), turn: null, queuedTurns: [], goal: null,
        state: null, pendingControl: null, stick: true, scrollTop: null, outbox: new Map(), interrupting: false, loaded: false,
        before: null, more: null, older: null };   // paged history: cursor of the next older page, its button, the running request
      const drafts = load('drafts', {});
      const stored = drafts[session.id];
      if (stored) { conv.draft = stored.text || ''; conv.attachments = (stored.attachments || []).map(item => ({ ...item, id: crypto.randomUUID(), status: 'ready', previewUrl: '' })); }
      for (const item of load('outbox:' + session.id, [])) conv.outbox.set(item.uuid, { ...item, status: 'queued' });
      convs.set(session.id, conv);
    }
    conv.session = session;
    return conv;
  }

  /* ───────── availability & catalog ───────── */
  async function init(account) {
    endLogin();
    chat.account = account || chat.account;
    chat.caps = null; chat.available = false; chat.checking = false; chat.capsFailures = 0; chat.retryAt = 0; chat.unavailableReason = '';
    const stored = load('drafts', {}).new;
    if (stored && !NEW.draft && !NEW.attachments.length) { NEW.draft = stored.text || ''; NEW.attachments = (stored.attachments || []).map(item => ({ ...item, id: crypto.randomUUID(), status: 'ready', previewUrl: '' })); }
    await checkCapabilities();
  }
  // Whether chat works on this server (/api/chat/capabilities). A failed or unanswered check is retried by itself
  // and with 重试, and the reason is shown — the page no longer sits on “连接中” when the server could not start
  // Claude Code; retry failed checks automatically so a temporary startup issue does not disable chat.
  const CAPS_RETRY_MS = [3_000, 6_000, 15_000, 30_000, 60_000];
  async function checkCapabilities({ recheck = false } = {}) {
    clearTimeout(chat.capsTimer); chat.capsTimer = 0;
    const authEpoch = state.authEpoch; const owner = chat.account;
    const live = () => state.authenticated && state.authEpoch === authEpoch && chat.account === owner;
    chat.checking = true; if (!chat.available) applyAvailability();
    let retryIn = 0;
    try {
      const caps = await api('/api/chat/capabilities' + (recheck ? '?recheck=1' : ''));
      if (!live()) return false;
      chat.caps = caps;
      chat.available = caps?.chat === true;
      if (chat.available) chat.unavailableReason = '';
      if (!chat.available) {
        chat.unavailableReason = caps?.reason || '后端报告对话模式未启用。';
        if (caps?.retryable) retryIn = caps.retryInMs || CAPS_RETRY_MS[0];
      }
      // This page speaks protocol 2 (cursor replay, acks, confirmed settings); an older bridge must be updated with it.
      else if ((caps.protocol || 1) < 2) { chat.available = false; chat.unavailableReason = '后端对话桥接是旧版本（协议 1），需要与这版前端一起更新。'; }
    } catch (error) {
      if (!live()) return false;
      chat.available = false;
      chat.unavailableReason = error.status === 404 ? '当前后端还没有对话接口（/api/chat/capabilities 返回 404），需要先部署后端对话桥接。'
        : `对话接口检查失败：${error.message}`;
      if (error.status !== 404) retryIn = CAPS_RETRY_MS[Math.min(chat.capsFailures, CAPS_RETRY_MS.length - 1)];
    }
    chat.checking = false;
    if (retryIn) {
      chat.capsFailures++;
      const delay = Math.min(60_000, Math.max(2_000, retryIn));
      chat.retryAt = Date.now() + delay;
      chat.capsTimer = setTimeout(() => { if (live()) checkCapabilities(); }, delay);
    } else { chat.capsFailures = 0; chat.retryAt = 0; }
    applyAvailability();
    if (chat.available) {
      // A conversation can be opened while the capability request is pending (or failing): its connect() was
      // deferred; establish the socket once support is confirmed.
      if (V && !V.socket) connect(V);
      loadCatalog().catch(() => {});
    }
    return chat.available;
  }
  async function loadCatalog() {
    const authEpoch = state.authEpoch; const owner = chat.account;
    const catalog = await api('/api/chat/catalog');
    if (state.authenticated && authEpoch === state.authEpoch && owner === chat.account) setCatalog(catalog);
  }
  function setCatalog(catalog) {
    if (!catalog) return;
    chat.catalog = { commands: [], models: [], skills: [], plugins: [], terminalCommands: [], permissionModes: null, ...chat.catalog, ...catalog };
    updateChips();
  }
  // “Not available” with its reason and when it is checked again (welcome page banner, conversation bar, sidebar).
  function unavailableText() {
    if (chat.checking && !chat.unavailableReason) return '正在检查对话功能…';
    const wait = chat.retryAt ? Math.max(1, Math.round((chat.retryAt - Date.now()) / 1000)) : 0;
    return chat.unavailableReason + (chat.checking ? ' 正在重新检查…' : wait ? ` 约 ${wait} 秒后自动重试。` : '');
  }
  function applyAvailability() {
    const simulated = chat.caps?.simulated === true;
    const pending = !chat.available && !chat.unavailableReason;   // first check still running
    els.unavailable.classList.toggle('hidden', chat.available || pending);
    q('#chat-unavailable-title').textContent = chat.caps?.retryable || chat.retryAt ? '对话暂时不可用' : '对话模式尚未接通';
    q('#chat-unavailable-text').textContent = unavailableText() + ' 终端、文件与导出功能不受影响。';
    q('#chat-unavailable-retry').classList.toggle('hidden', !(chat.caps?.retryable || chat.retryAt));
    q('#chat-unavailable-retry').disabled = chat.checking;
    if (V) updateBanners();
    if (typeof scheduleRenderSessions === 'function') scheduleRenderSessions();
    q('#session-kind-chat').disabled = !chat.available;
    if (!chat.available && q('#session-kind').value === 'chat') q('#session-kind').value = 'claude';
    for (const id of ['#composer-permission', '#composer-model', '#composer-commands', '#composer-attach']) q(id).disabled = !chat.available;
    els.input.placeholder = chat.available ? '今天想做什么？输入 / 选择命令、技能或插件'
      : chat.caps?.retryable || chat.retryAt ? '对话暂时不可用，恢复后即可发送（草稿会保留）' : '对话模式尚未接通 · 可先改用 Claude 终端';
    const source = q('#chat-source');
    source.textContent = !chat.available ? '' : simulated ? '演示数据 · 非真实 Claude 回复' : `Claude Code ${chat.caps?.claudeVersion || ''} · 结构化模式`;
    source.className = 'chat-source' + (simulated ? ' simulated' : chat.available ? ' live' : '');
    document.body.classList.toggle('chat-simulated', simulated);
    q('#chat-open-terminal').classList.toggle('hidden', !chat.caps?.terminalResume);
    q('#chat-history-button').classList.toggle('hidden', !chat.available);
    updateButtons();
  }

  /* ───────── switching views ───────── */
  function mountComposer(slot) { if (els.composer.parentElement !== slot) slot.append(els.composer); closeMenus(); }
  function stash() {
    // Leaving a view keeps everything; only the socket closes (the backend keeps the task running).
    if (!V) { NEW.draft = els.input.value; persistDraft(NEW); return; }
    V.draft = els.input.value; V.scrollTop = els.scroll.scrollTop; persistDraft(V);
    disconnect(V);
  }
  // The new conversation's folder decides its default permission mode: Claude Code reads project settings
  // from the folder it starts in, so the default is re-read for that folder whenever it changes.
  // Display only: what is sent never depends on this read (see submit).
  function setDraftProject(project) {
    const changed = chat.draftDefault?.directory !== project;
    chat.draftSettings.project = project;
    if (!changed) return;
    // The previous folder's default is dropped at once; it is never shown or used for this folder.
    chat.draftDefault = { directory: project, mode: null, state: 'loading' };
    if (chat.account && typeof SettingsUI !== 'undefined') SettingsUI.draftDefaults?.(project);
  }
  // The new conversation's permission chip: the explicit choice, else the folder default once read for this folder.
  function draftMode() {
    if (chat.draftSettings.permissionModeChosen) return { mode: chat.draftSettings.permissionMode, state: 'chosen' };
    const known = chat.draftDefault?.directory === (chat.draftSettings.project || '') ? chat.draftDefault : null;
    return known?.state === 'ok' ? { mode: known.mode, state: 'default' } : { mode: null, state: known?.state || 'loading' };
  }
  function showWelcome() {
    stash(); V = C = null;
    els.host.replaceChildren(); setGoal(null);
    mountComposer(q('#welcome-composer-slot'));
    els.composer.classList.add('is-welcome');
    setDraftProject(chat.draftSettings.project || state.directory || '');
    loadComposer(); updateChips(); updateBanners();
  }
  function open(session) {
    if (V?.id === session.id) { V.session = session; updateChips(); updateBanners(); return; }
    stash();
    V = C = convFor(session);
    q('#chat-panel').classList.remove('hidden');
    mountComposer(q('#chat-composer-slot')); els.composer.classList.remove('is-welcome');
    els.host.replaceChildren(V.el);
    setGoal(V.goal); loadComposer(); updateChips(); updateBanners(); indicator(); updateButtons();
    // Restore where the reader was; otherwise follow the latest output.
    const view = V;
    requestAnimationFrame(() => { if (V !== view) return; if (view.scrollTop !== null && !view.stick) els.scroll.scrollTop = view.scrollTop; else scrollToBottom(true); updateJump(); });
    connect(V);
    if (!isMobile()) setTimeout(() => els.input.focus(), 0);
  }
  function close() {
    stash(); V = C = null;
    q('#chat-panel').classList.add('hidden');
  }
  function liveLogin(operation) {
    return state.authenticated && state.authEpoch === operation.authEpoch && chat.account === operation.account;
  }
  function endLogin() {
    clearTimeout(saveTimer); saveTimer = 0;
    clearTimeout(chat.capsTimer); chat.capsTimer = 0;
    if (chat.account) stash();
    const creation = chat.creating; chat.creating = null;
    creation?.controller.abort();
  }
  function reset() {
    endLogin();
    for (const conv of convs.values()) disconnect(conv);
    convs.clear(); V = C = null; Object.assign(NEW, blankHolder('new'));
    chat.account = '';   // nothing is stored until the next account is known
    els.host.replaceChildren(); els.input.value = ''; renderAttachments(); autosize();
    chat.catalog = null; chat.draftSettings = { project: '', model: '', permissionMode: null, name: '' }; chat.draftDefault = null; chat.creating = null;
    q('#chat-panel').classList.add('hidden');
  }
  function forget(id) {
    const conv = convs.get(id); if (!conv) return;
    disconnect(conv); convs.delete(id);
    const drafts = load('drafts', {}); delete drafts[id]; save('drafts', drafts); save('outbox:' + id, undefined);
    if (V?.id === id) V = C = null;
  }
  function loadComposer() {
    const target = holder();
    els.input.value = target.draft || ''; autosize(); renderAttachments(); updateButtons();
  }
  function persistDraft(target) {
    const drafts = load('drafts', {});
    const attachments = target.attachments.filter(item => item.status === 'ready').map(({ name, path, size, mime }) => ({ name, path, size, mime }));
    if (!target.draft && !attachments.length) delete drafts[target.id];
    else drafts[target.id] = { text: target.draft, attachments, at: Date.now() };
    save('drafts', drafts);
  }
  function scheduleDraftSave() {
    const target = holder(); target.draft = els.input.value;
    const authEpoch = state.authEpoch; const owner = chat.account;
    clearTimeout(saveTimer); saveTimer = setTimeout(() => {
      if (state.authenticated && authEpoch === state.authEpoch && owner === chat.account) persistDraft(target);
    }, 250);
  }

  /* ───────── socket per visible conversation ───────── */
  function disconnect(conv) {
    conv.gen++; clearTimeout(conv.retryTimer); conv.synced = false;
    const socket = conv.socket; conv.socket = null;
    if (socket && socket.readyState <= 1) socket.close(1000, 'Client switched');
    if (conv.pendingControl) cancelControl(conv, '连接已切换，设置以重新连接后的状态为准。');
  }
  function connect(conv) {
    // Chat is off (or still being checked): no socket; show why, in the bar and in the sidebar (“不可用”).
    if (!chat.available) { if (conv === V) { updateBanners(); if (typeof scheduleRenderSessions === 'function') scheduleRenderSessions(); } return; }
    disconnect(conv);
    const generation = conv.gen;
    conv.connecting = true; if (conv === V) { updateBanners(); connection('连接中…', 'accent'); }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    // Resume only from a snapshot this view actually finished loading (v1.6.0): if the link dropped between
    // `hello` and `synced` (a long transcript takes a moment to read), the server would otherwise skip the
    // history and the view stayed empty — “还没有消息” (seen on 2026-11-17).
    const params = new URLSearchParams({ chat: conv.id });
    if (conv.epoch && conv.complete) { params.set('epoch', conv.epoch); params.set('after', String(conv.cursor)); }
    const ws = new WebSocket(`${protocol}//${location.host}/ws?${params}`);
    conv.socket = ws;
    ws.addEventListener('message', event => {
      if (generation !== conv.gen) return;
      let data; try { data = JSON.parse(event.data); } catch { return; }
      try { handleServer(conv, data); } catch (error) { console.error(error); }
    });
    ws.addEventListener('close', event => {
      if (generation !== conv.gen || !state.authenticated) return;
      conv.synced = false; conv.socket = null; conv.connecting = false;
      if (conv.pendingControl) cancelControl(conv, '连接断开，设置是否生效以重新连接后的状态为准。');
      for (const item of conv.outbox.values()) if (item.status === 'sending') setOutbox(conv, item, 'queued');
      if (event.code === 4001) { conv.epoch = ''; conv.cursor = 0; connect(conv); return; }   // backend asks for a full reload
      if (event.code === 1008 || (event.code === 1000 && event.reason)) {
        conv.lost = event.reason || '连接被关闭。'; if (conv === V) { connection('已断开'); updateBanners(); }
        return;
      }
      conv.lost = '连接已断开，正在重新连接…';
      if (conv === V) { connection('重新连接中…', 'accent'); updateBanners(); }
      const delay = Math.min(10000, 800 * 2 ** conv.retry); conv.retry++;
      conv.retryTimer = setTimeout(() => { if (generation === conv.gen && conv === V) connect(conv); }, delay);
    });
    ws.addEventListener('error', () => {});
  }
  function sendSocket(conv, data) {
    if (conv.socket?.readyState !== WebSocket.OPEN || !conv.synced) return false;
    conv.socket.send(JSON.stringify(data)); return true;
  }
  function handleServer(conv, data) {
    const visible = conv === V;
    switch (data.type) {
      case 'hello':
        conv.lost = ''; conv.retry = 0;
        if (!data.resume) { resetThread(conv); conv.complete = false; }
        conv.epoch = data.epoch; applyState(conv, data.state || {}, true);
        break;
      case 'history':
        conv.epoch = data.epoch || conv.epoch;
        withView(conv, () => {
          if (data.error) notice(data.error, 'error');
          renderMessages(data.messages || []); conv.turn = null;
        });
        setBefore(conv, data.before);
        break;
      case 'synced':
        conv.synced = true; conv.complete = true; conv.connecting = false; conv.cursor = Math.max(conv.cursor, data.cursor || 0); conv.loaded = true;
        withView(conv, () => {
          if (!conv.state || conv.state.activity === 'idle') for (const card of conv.tools.values()) if (['running', 'pending'].includes(card.dataset.state)) setToolState(card, 'unknown', '未完成');
          if (!conv.el.querySelector('.turn, .chat-notice, .history-more')) conv.el.append(emptyThread(conv));
          renderOutbox(conv);
        });
        flushOutbox(conv);
        if (visible) { connection('已连接', 'green'); updateBanners(); scrollToBottom(false); loadOlderIfNear(); }
        break;
      case 'state': applyState(conv, data.state || {}, false); break;
      case 'catalog': setCatalog(data.catalog); break;
      case 'ack': onAck(conv, data); break;
      case 'control_result': onControlResult(conv, data); break;
      case 'error':
        if (visible) toast(data.message || '操作失败。');
        break;
      default:
        if (typeof data.seq === 'number') {
          if (data.seq <= conv.cursor) return;   // already applied (defensive; the server replays from the cursor)
          conv.cursor = data.seq;
          withView(conv, () => applyEvent(conv, data));
        }
    }
  }
  function applyEvent(conv, data) {
    switch (data.type) {
      case 'sdk': handleSdk(data.message, false); break;
      case 'permission_request': showPermission(data); break;
      case 'permission_resolved': resolvePermission(data.requestId, data.decision, data.reason); break;
      case 'notice': notice(data.text, data.level || 'info'); break;
      default: break;
    }
  }
  // Rendering helpers operate on C; events for a cached background view render into its own DOM.
  function withView(conv, fn) {
    const previous = C; C = conv;
    try { fn(); } finally { C = previous; }
    if (conv === V) scheduleScroll();
  }
  function resetThread(conv) {
    conv.el.replaceChildren(); conv.turn = null; conv.queuedTurns = []; conv.stream = null;
    conv.msgBlocks.clear(); conv.tools.clear(); conv.permissions.clear(); conv.cursor = 0;
    conv.before = null; conv.more = null; conv.older = null;
    if (conv === V) { conv.stick = true; updateJump(); }
  }
  /* ───────── older history: one page at a time, when the reader gets near the top ───────── */
  function renderMessages(messages) {
    let failures = 0;
    for (const message of messages) {
      try { handleSdk(message, true); }
      catch (error) { failures++; console.error('[chat] failed to render a history message', error); }
    }
    if (failures) C.el.append(h('div', 'chat-notice', `${failures} 条历史消息无法显示。`));
  }
  function setBefore(conv, before) {
    conv.before = Number.isInteger(before) ? before : null;
    if (conv.before === null) { conv.more?.remove(); conv.more = null; return; }
    if (!conv.more) {
      conv.more = h('button', 'history-more'); conv.more.type = 'button';
      conv.more.addEventListener('click', () => loadOlder(conv));
      conv.el.prepend(conv.more);
    }
    conv.more.textContent = '加载更早的消息'; conv.more.disabled = false; conv.more.classList.remove('failed');
  }
  function loadOlderIfNear() {
    if (V?.synced && V.more && !V.more.classList.contains('failed') && els.scroll.clientHeight && els.scroll.scrollTop < 600) loadOlder(V);
  }
  async function loadOlder(conv) {
    if (conv.older || conv.before === null) return;
    const request = conv.older = {}; const more = conv.more;
    more.disabled = true; more.classList.remove('failed'); more.textContent = '正在加载更早的消息…';
    try {
      const data = await api(`/api/sessions/${conv.id}/messages?before=${conv.before}`);
      if (conv.older !== request) return;   // the view was reloaded meanwhile
      conv.older = null;
      // Hidden view: its reading position cannot be kept. Asked again when it is on screen.
      if (conv !== V) { setBefore(conv, conv.before); return; }
      prependHistory(conv, data.messages || [], data.before);
      loadOlderIfNear();
    } catch (error) {
      if (conv.older !== request) return;
      conv.older = null; more.disabled = false; more.classList.add('failed'); more.textContent = '加载失败，点这里重试'; more.title = error.message;
    }
  }
  // Rendered apart from the live view, then put above it; what the reader is looking at does not move.
  function prependHistory(conv, messages, before) {
    const part = { el: h('div'), turn: null, queuedTurns: [], stream: null, msgBlocks: new Map(), tools: new Map(), permissions: new Map(), goal: null, state: null };
    withView(part, () => {
      renderMessages(messages);
      for (const card of part.tools.values()) if (['running', 'pending'].includes(card.dataset.state)) setToolState(card, 'unknown', '未完成');
    });
    const next = conv.more.nextElementSibling; let anchor = next;
    const insert = () => { conv.more.after(...part.el.childNodes); setBefore(conv, before); };
    const last = part.el.lastElementChild;
    if (last?.classList.contains('turn') && next?.classList.contains('turn') && !next.querySelector(':scope > .msg-user')) {
      // The page border fell inside a turn: join its two halves.
      const into = next.querySelector(':scope > .msg-assistant'); anchor = into.firstElementChild || next;
      const top = anchor.getBoundingClientRect().top;
      into.prepend(...last.querySelector(':scope > .msg-assistant').childNodes);
      const question = last.querySelector(':scope > .msg-user'); if (question) next.prepend(question);
      last.remove(); keepPlace(anchor, top, insert);
    } else keepPlace(anchor, anchor?.getBoundingClientRect().top, insert);
    for (const [id, card] of part.tools) if (!conv.tools.has(id)) conv.tools.set(id, card);
  }
  function keepPlace(anchor, top, insert) {
    els.scroll.style.overflowAnchor = 'none';   // or the browser would correct the position a second time
    insert();
    if (anchor) els.scroll.scrollTop += anchor.getBoundingClientRect().top - top;
    requestAnimationFrame(() => requestAnimationFrame(() => { els.scroll.style.overflowAnchor = ''; }));
  }
  function emptyThread(conv) {
    const node = h('div', 'chat-empty');
    node.append(h('strong', '', conv.session?.name || '新对话'), h('span', '', '还没有消息。输入内容开始，或输入 / 选择命令。'));
    return node;
  }
  // Server state is authoritative: busy, pending confirmations, writer, model and permission mode.
  function applyState(conv, next, fromHello) {
    conv.state = { ...(conv.state || {}), ...next };
    if (conv.session) conv.session.status = { ...(conv.session.status || {}), activity: next.activity, process: next.process, writer: next.writer, lastTurn: next.lastTurn,
      pending: (next.pending || []).length, error: next.error?.message || null, model: next.model, permissionMode: next.permissionMode };
    if (next.activity === 'idle') conv.interrupting = false;
    if ('goal' in next && next.goal !== undefined) { conv.goal = next.goal; if (conv === V) withView(conv, () => setGoal(conv.goal)); }
    if (Array.isArray(next.pending) && !fromHello) {
      withView(conv, () => {
        const ids = new Set(next.pending.map(item => item.requestId));
        for (const pending of next.pending) showPermission(pending);
        for (const id of [...conv.permissions.keys()]) if (!ids.has(id)) resolvePermission(id, 'cancel', '');
      });
    }
    if (conv === V) { withView(conv, indicator); updateButtons(); updateChips(); updateBanners(); }
    window.dispatchEvent(new CustomEvent('chat-status', { detail: { id: conv.id, status: conv.session?.status } }));
  }
  const busy = conv => Boolean(conv?.state && ['generating', 'interrupting'].includes(conv.state.activity));

  /* ───────── SDK message handling ───────── */
  function handleSdk(message, history) {
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'system':
        if (message.subtype === 'compact_boundary') notice('对话上下文已压缩，较早的细节可能被概括。', 'info');
        break;
      case 'stream_event': if (!message.parent_tool_use_id) handleStream(message.event || {}); break;
      case 'assistant':
        if (message.parent_tool_use_id) subagentNote(message);
        else { finalizeAssistant(message.message || {}, history); goalFromText(message.message || {}); }
        break;
      case 'user': handleUser(message, history); break;
      case 'result': if (!history) endTurn(message); break;
      case 'active_goal': setGoal(message.value); break;
      case 'rate_limit_event': {
        const info = message.rate_limit_info || {};
        if (info.status && info.status !== 'allowed') notice(`订阅用量受限${info.resetsAt ? '，将于 ' + new Date(info.resetsAt * 1000).toLocaleTimeString() + ' 重置' : ''}。`, 'warn');
        break;
      }
      default: break;
    }
  }
  function ensureTurn() {
    if (!C.turn) {
      C.el.querySelector('.chat-empty')?.remove();
      const turn = h('div', 'turn'); const assistant = h('div', 'msg-assistant');
      turn.append(assistant); C.el.append(turn); C.turn = { el: turn, assistant };
    }
    return C.turn;
  }
  // Claude Code may not emit active_goal in stream-json mode; /goal reports through
  // synthetic assistant text ("Goal set: …", "Goal cleared: …", "Goal achieved", "Goal still active · …").
  function goalFromText(message) {
    const text = (message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
    if (!text || (message.model && message.model !== '<synthetic>' && !/^(Goal (set|cleared|achieved|still active)|No goal set)/.test(text))) return;
    let match;
    if ((match = /^Goal set: ([\s\S]+)$/.exec(text))) setGoal({ condition: match[1].trim(), iterations: 0, set_at: Date.now() });
    else if (/^Goal (cleared|achieved)/.test(text)) { if (C.goal) notice(/^Goal achieved/.test(text) ? '目标已达成。' : '目标已清除。', 'info'); setGoal(null); }
    else if (/^No goal set/.test(text)) setGoal(null);
    else if ((match = /^Goal still active\s*·?\s*([\s\S]*)$/.exec(text)) && C.goal) setGoal({ ...C.goal, last_reason: match[1].trim().slice(0, 120) });
  }
  function commandText(content) {
    const match = /<command-name>([^<]*)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/.exec(content);
    return match ? (match[1].trim() + ' ' + match[2].trim()).trim() : null;
  }
  function handleUser(message, history) {
    const content = message.message?.content;
    if (message.parent_tool_use_id) return;
    if (Array.isArray(content) && content.some(block => block?.type === 'tool_result')) {
      for (const block of content) if (block?.type === 'tool_result') toolResult(block, message.tool_use_result);
      return;
    }
    let text = typeof content === 'string' ? content : (content || []).filter(block => block?.type === 'text').map(block => block.text).join('\n');
    if (message.isMeta || message.isSynthetic || !text.trim()) return;
    if (/^<(local-command-caveat|system-reminder|local-command-stdout|command-message)/.test(text.trim())) return;
    const command = commandText(text);
    if (command) {
      text = command;
      // The CLI re-states a slash command we just sent; skip it when it matches the latest bubble.
      const bubbles = C.el.querySelectorAll('.msg-user .bubble');
      if (!history && bubbles.length && bubbles[bubbles.length - 1].textContent.replace(/\s+/g, ' ').trim() === command.replace(/\s+/g, ' ')) return;
    }
    // Claude Code records a synthetic marker after an interrupt; the turn footer already says so.
    if (/^\[Request interrupted by user[^\]]*\]$/.test(text.trim())) return;
    if (message.uuid) {
      const existing = C.el.querySelector(`.msg-user[data-uuid="${CSS.escape(message.uuid)}"]`);
      if (existing) { markSent(existing); return; }
    }
    userBubble(text, [], message.uuid, false);
  }
  function splitAttachments(text) {
    const lines = text.split('\n'); const files = [];
    while (lines.length && /^\[附件\] /.test(lines.at(-1))) files.unshift(lines.pop().slice(5).trim());
    while (lines.length && !lines.at(-1).trim()) lines.pop();
    return { text: lines.join('\n'), files };
  }
  function userBubble(raw, attachments, uuid, queued) {
    C.el.querySelector('.chat-empty')?.remove();
    const parsed = splitAttachments(raw);
    const files = attachments.length ? attachments : parsed.files.map(path => ({ name: path.split('/').pop(), path }));
    const turn = h('div', 'turn'); const wrap = h('div', 'msg-user' + (queued ? ' queued' : ''));
    if (uuid) wrap.dataset.uuid = uuid;
    if (files.length) {
      const row = h('div', 'msg-attachments');
      for (const file of files) {
        const chip = h('span', 'msg-attachment');
        if (file.previewUrl) { const img = h('img'); img.src = file.previewUrl; img.alt = ''; chip.append(img); }
        else chip.append(icon(/\.(png|jpe?g|gif|webp|svg)$/i.test(file.name) ? 'image' : 'file'));
        chip.append(h('span', '', file.name)); chip.title = file.path || file.name; row.append(chip);
      }
      wrap.append(row);
    }
    const isCommand = /^\/[\w:.-]+/.test(parsed.text.trim());
    const bubble = h('div', 'bubble' + (isCommand ? ' command' : ''));
    if (isCommand) { const [, name, rest] = /^(\/[\w:.-]+)\s*([\s\S]*)$/.exec(parsed.text.trim()); bubble.append(h('code', 'cmd-name', name)); if (rest) bubble.append(document.createTextNode(' ' + rest)); }
    else bubble.textContent = parsed.text;
    wrap.append(bubble);
    if (queued) wrap.append(h('span', 'queued-tag', '已排队 · Claude 完成当前步骤后处理'));
    const assistant = h('div', 'msg-assistant');
    turn.append(wrap, assistant);
    C.el.append(turn);
    // A queued message waits below the running turn; it takes over when that turn ends.
    if (queued && C.turn) C.queuedTurns.push({ el: turn, assistant });
    else C.turn = { el: turn, assistant };
    return wrap;
  }

  function handleStream(event) {
    const turn = ensureTurn();
    switch (event.type) {
      case 'message_start': C.stream = { id: event.message?.id || 'msg-' + Date.now(), blocks: {} }; break;
      case 'content_block_start': {
        if (!C.stream) C.stream = { id: 'msg-' + Date.now(), blocks: {} };
        const block = event.content_block || {};
        let record;
        if (block.type === 'text') record = createTextBlock(turn, '');
        else if (block.type === 'thinking') record = createThinkingBlock(turn, '', true);
        else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
          const card = toolCard({ id: block.id, name: block.name, input: {} }, turn); setToolState(card, 'running', '准备中…');
          record = { type: 'tool_use', id: block.id, json: '', card };
        } else return;
        record.msgId = C.stream.id; C.stream.blocks[event.index] = record;
        const list = C.msgBlocks.get(record.msgId) || []; list.push(record); C.msgBlocks.set(record.msgId, list);
        indicator();
        break;
      }
      case 'content_block_delta': {
        const record = C.stream?.blocks[event.index]; const delta = event.delta || {};
        if (!record) return;
        if (delta.type === 'text_delta') { record.text += delta.text || ''; queueRender(record); }
        else if (delta.type === 'thinking_delta') { record.text += delta.thinking || ''; queueRender(record); }
        else if (delta.type === 'input_json_delta') record.json += delta.partial_json || '';
        break;
      }
      case 'content_block_stop': {
        const record = C.stream?.blocks[event.index];
        if (!record) return;
        if (record.type === 'tool_use') { try { updateToolInput(record.card, JSON.parse(record.json || '{}')); } catch { /* final assistant message fills it */ } if (record.card.dataset.state === 'pending') setToolState(record.card, 'running', '运行中…'); }
        else renderRecord(record, true);
        break;
      }
      case 'message_stop': C.stream = null; break;
      default: break;
    }
  }
  function createTextBlock(turn, text) {
    const el = h('div', 'md'); turn.assistant.append(el);
    return { type: 'text', text, el, final: false };
  }
  function createThinkingBlock(turn, text, live) {
    const el = h('details', 'thinking' + (live ? ' live' : ''));
    const summary = h('summary'); summary.append(icon('brain'), h('span', '', live ? '正在思考…' : '思考过程'));
    const body = h('div', 'thinking-body'); el.append(summary, body); turn.assistant.append(el);
    return { type: 'thinking', text, el, body, final: false };
  }
  function queueRender(record) {
    pendingRender.add(record);
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      for (const item of pendingRender) renderRecord(item, item.done);
      pendingRender.clear(); scheduleScroll();
    });
  }
  function renderRecord(record, final) {
    if (record.type === 'text') { Markdown.render(record.text, record.el); record.el.classList.toggle('streaming', !final); }
    else if (record.type === 'thinking') {
      record.body.textContent = record.text;
      if (final) { record.el.classList.remove('live'); record.el.querySelector('summary span').textContent = record.text.trim() ? '思考过程' : '思考过程（内容未公开）'; }
    }
    if (final) record.done = true;
  }
  function finalizeAssistant(message, history) {
    const turn = ensureTurn();
    const records = C.msgBlocks.get(message.id) || [];
    for (const block of message.content || []) {
      if (block.type === 'tool_use' || block.type === 'server_tool_use') {
        const card = C.tools.get(block.id) || toolCard(block, turn);
        updateToolInput(card, block.input || {});
        if (card.dataset.state === 'pending' || !card.dataset.state) setToolState(card, 'running', history ? '' : '运行中…');
        const record = records.find(item => item.type === 'tool_use' && item.id === block.id); if (record) record.reconciled = true;
      } else if (block.type === 'text' || block.type === 'thinking') {
        const value = block.type === 'text' ? block.text : block.thinking;
        // Streamed blocks are reconciled in order with the authoritative assistant message.
        let record = records.find(item => item.type === block.type && !item.reconciled);
        if (!record) {
          if (!value?.trim()) continue;
          record = block.type === 'text' ? createTextBlock(turn, value) : createThinkingBlock(turn, value, false);
        }
        record.reconciled = true; record.text = value || record.text; renderRecord(record, true);
      }
    }
    indicator();
  }
  function subagentNote(message) {
    const card = C.tools.get(message.parent_tool_use_id);
    const text = (message.message?.content || []).filter(block => block.type === 'text').map(block => block.text).join(' ').trim();
    const tools = (message.message?.content || []).filter(block => block.type === 'tool_use').map(block => describeTool(block.name, block.input).title);
    if (!card || (!text && !tools.length)) return;
    card.querySelector('.tool-status').textContent = (tools.length ? '子代理：' + tools.join('、') : '子代理：' + text).slice(0, 60);
  }

  /* ───────── tool cards ───────── */
  const shortPath = value => String(value || '').replace(/^\/workspace\//, '');
  function describeTool(name = '', input = {}) {
    const first = Object.values(input).find(value => typeof value === 'string') || '';
    switch (name) {
      case 'Bash': return { icon: 'terminal', title: '运行命令', summary: input.command, detail: input.description, code: input.command, lang: 'bash', verb: '运行这个命令' };
      case 'Read': return { icon: 'eye', title: '读取文件', summary: shortPath(input.file_path), verb: '读取这个文件' };
      case 'Write': return { icon: 'file-plus', title: '写入文件', summary: shortPath(input.file_path), code: input.content, lang: (input.file_path || '').split('.').pop(), verb: '写入这个文件' };
      case 'Edit': case 'MultiEdit': return { icon: 'pencil', title: '编辑文件', summary: shortPath(input.file_path), diff: input.edits || (input.old_string !== undefined ? [{ old_string: input.old_string, new_string: input.new_string }] : null), verb: '修改这个文件' };
      case 'NotebookEdit': return { icon: 'pencil', title: '编辑笔记本', summary: shortPath(input.notebook_path), verb: '修改这个笔记本' };
      case 'Glob': return { icon: 'search', title: '查找文件', summary: input.pattern };
      case 'Grep': return { icon: 'search', title: '搜索内容', summary: input.pattern + (input.path ? ' · ' + shortPath(input.path) : '') };
      case 'WebFetch': return { icon: 'globe', title: '读取网页', summary: input.url, verb: '访问这个网页' };
      case 'WebSearch': case 'web_search': return { icon: 'globe', title: '联网搜索', summary: input.query, verb: '联网搜索' };
      case 'Task': case 'Agent': return { icon: 'bot', title: '子代理', summary: input.description || input.subagent_type, markdown: input.prompt };
      case 'TodoWrite': return { icon: 'list', title: '任务清单', todos: input.todos, summary: input.todos ? `${input.todos.filter(todo => todo.status === 'completed').length}/${input.todos.length} 已完成` : '' };
      case 'Skill': return { icon: 'book', title: '使用技能', summary: input.skill || input.command || first };
      case 'ExitPlanMode': return { icon: 'list', title: '提交计划', markdown: input.plan, verb: '按这个计划开始执行' };
      case 'AskUserQuestion': return { icon: 'help', title: 'Claude 提问', summary: input.questions?.[0]?.question || first };
      default:
        if (name.startsWith('mcp__')) { const [, server, tool] = name.split('__'); return { icon: 'server', title: `MCP · ${server}`, summary: tool + (first ? ' · ' + first : ''), verb: `调用 ${server} 的 ${tool}` }; }
        return { icon: 'tool', title: name || '工具', summary: first };
    }
  }
  function toolCard(block, turn) {
    const card = h('div', 'tool-card'); card.dataset.tool = block.name || ''; card.dataset.state = 'pending';
    const head = h('button', 'tool-head'); head.type = 'button'; head.setAttribute('aria-expanded', 'false');
    const glyph = h('span', 'tool-icon'); const title = h('span', 'tool-title'); const summary = h('code', 'tool-summary'); const status = h('span', 'tool-status');
    const chevron = icon('chevron'); chevron.classList.add('tool-chevron');
    head.append(glyph, title, summary, status, chevron);
    const body = h('div', 'tool-body hidden'); const input = h('div', 'tool-input'); const output = h('div', 'tool-output hidden');
    body.append(input, output); card.append(head, body);
    head.addEventListener('click', () => {
      const open = body.classList.toggle('hidden') === false;
      head.setAttribute('aria-expanded', String(open)); card.classList.toggle('open', open);
    });
    (turn || ensureTurn()).assistant.append(card);
    if (block.id) { card.dataset.id = block.id; C.tools.set(block.id, card); }
    updateToolInput(card, block.input || {});
    return card;
  }
  function updateToolInput(card, input) {
    const info = describeTool(card.dataset.tool, input);
    const glyph = card.querySelector('.tool-icon'); glyph.replaceChildren(icon(info.icon));
    card.querySelector('.tool-title').textContent = info.title;
    const summary = card.querySelector('.tool-summary'); summary.textContent = (info.summary || '').split('\n')[0].slice(0, 160); summary.title = info.summary || '';
    const target = card.querySelector('.tool-input'); target.replaceChildren();
    if (info.detail) target.append(h('p', 'tool-detail', info.detail));
    if (info.diff) for (const edit of info.diff) target.append(diffView(edit.old_string || '', edit.new_string || ''));
    else if (info.todos) target.append(todoList(info.todos));
    else if (info.markdown) target.append(Markdown.render(info.markdown, h('div', 'md small')));
    else if (info.code) { const pre = h('pre', 'tool-code'); const code = h('code'); code.append(Markdown.highlight(info.code.length > 8000 ? info.code.slice(0, 8000) + '\n…' : info.code, info.lang)); pre.append(code); target.append(pre); }
    else if (Object.keys(input).length) { const pre = h('pre', 'tool-code'); pre.textContent = JSON.stringify(input, null, 2).slice(0, 8000); target.append(pre); }
    card._info = info; card._input = input;
    if (info.todos) { card.querySelector('.tool-body').classList.remove('hidden'); card.classList.add('open'); card.querySelector('.tool-head').setAttribute('aria-expanded', 'true'); }
  }
  function diffView(before, after) {
    const box = h('div', 'diff');
    const add = (text, kind) => { for (const line of text.split('\n')) box.append(h('div', 'diff-line ' + kind, (kind === 'del' ? '− ' : '+ ') + line)); };
    if (before) add(before.length > 6000 ? before.slice(0, 6000) + '\n…' : before, 'del');
    add(after.length > 6000 ? after.slice(0, 6000) + '\n…' : after, 'add');
    return box;
  }
  function todoList(todos) {
    const list = h('ul', 'todo-list');
    for (const todo of todos) {
      const item = h('li', 'todo ' + (todo.status || 'pending'));
      item.append(h('span', 'todo-mark', todo.status === 'completed' ? '✓' : todo.status === 'in_progress' ? '●' : ''), h('span', '', todo.status === 'in_progress' ? (todo.activeForm || todo.content) : todo.content));
      list.append(item);
    }
    return list;
  }
  function setToolState(card, value, label) {
    card.dataset.state = value; card.querySelector('.tool-status').textContent = label ?? '';
  }
  function toolResult(block, structured) {
    const card = C.tools.get(block.tool_use_id);
    if (!card) return;
    let text = typeof block.content === 'string' ? block.content
      : (block.content || []).map(part => part.type === 'text' ? part.text : part.type === 'image' ? '[图片]' : '').join('\n');
    if (structured && typeof structured === 'object' && typeof structured.stdout === 'string' && !text) text = structured.stdout + (structured.stderr ? '\n' + structured.stderr : '');
    const denied = card.dataset.decision === 'deny';
    setToolState(card, denied ? 'denied' : block.is_error ? 'error' : 'done', denied ? '已拒绝' : block.is_error ? '出错' : '完成');
    const output = card.querySelector('.tool-output');
    output.replaceChildren();
    if (text && card.dataset.tool !== 'TodoWrite') {
      const pre = h('pre', 'tool-result' + (block.is_error ? ' error' : ''));
      const length = block.full_length || text.length;   // the server already cuts long output
      pre.textContent = length > 12000 ? text.slice(0, 12000) + `\n…（共 ${length.toLocaleString()} 字符，已截断显示）` : text;
      output.append(h('div', 'tool-output-label', block.is_error ? '错误信息' : '输出'), pre); output.classList.remove('hidden');
    }
    if (block.is_error && !denied) { card.querySelector('.tool-body').classList.remove('hidden'); card.classList.add('open'); card.querySelector('.tool-head').setAttribute('aria-expanded', 'true'); }
  }

  /* ───────── permissions & questions ───────── */
  function showPermission(request) {
    if (!request?.requestId || C.permissions.has(request.requestId)) return;
    const conv = C;
    const turn = ensureTurn();
    const card = (request.toolUseId && C.tools.get(request.toolUseId)) || toolCard({ id: request.toolUseId, name: request.toolName, input: request.input || {} }, turn);
    if (request.input) updateToolInput(card, request.input);
    const question = request.kind === 'question' || request.toolName === 'AskUserQuestion';
    setToolState(card, 'waiting', question ? '等待回答' : '等待确认');
    const box = question ? questionBox(conv, request, card) : permissionBox(conv, request, card);
    card.append(box);
    C.permissions.set(request.requestId, { card, box });
    if (conv === V) { indicator(); updateButtons(); scheduleScroll(); if (!isMobile() && V.stick) box.querySelector('button')?.focus({ preventScroll: true }); }
  }
  function permissionBox(conv, request, card) {
    const info = describeTool(request.toolName, request.input || {});
    const box = h('div', 'permission-box'); box.setAttribute('role', 'group'); box.setAttribute('aria-label', '权限确认');
    const head = h('div', 'permission-head'); head.append(icon('shield'), h('strong', '', `Claude 想要${info.verb || '使用 ' + (request.toolName || '工具')}`));
    box.append(head);
    if (info.code || info.summary) { const pre = h('pre', 'permission-preview'); pre.textContent = (info.code || info.summary).slice(0, 2000); box.append(pre); }
    if (request.description && request.description !== info.code) box.append(h('p', 'permission-reason', request.description));
    if (request.decisionReason) box.append(h('p', 'permission-reason', request.decisionReason));
    const actions = h('div', 'permission-actions');
    const allow = h('button', 'primary small', '允许'); allow.type = 'button';
    const always = h('button', 'secondary small', '本会话内都允许'); always.type = 'button'; always.title = '把这类操作加入本会话的允许规则';
    const deny = h('button', 'secondary small deny', '拒绝'); deny.type = 'button';
    actions.append(allow); if (request.suggestions?.length) actions.append(always); actions.append(deny);
    const reasonRow = h('div', 'permission-deny hidden');
    const reason = h('input'); reason.placeholder = '告诉 Claude 原因或改用的做法（可选）'; reason.maxLength = 500; reason.setAttribute('aria-label', '拒绝原因');
    const confirmDeny = h('button', 'secondary small deny', '确认拒绝'); confirmDeny.type = 'button';
    reasonRow.append(reason, confirmDeny);
    box.append(actions, reasonRow);
    const respond = (decision, remember, message) => answerRequest(conv, box, card, { requestId: request.requestId, decision, remember, message });
    allow.addEventListener('click', () => respond('allow', false));
    always.addEventListener('click', () => respond('allow', true));
    deny.addEventListener('click', () => { reasonRow.classList.remove('hidden'); actions.classList.add('hidden'); reason.focus(); });
    confirmDeny.addEventListener('click', () => respond('deny', false, reason.value.trim()));
    reason.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); confirmDeny.click(); } });
    return box;
  }
  // AskUserQuestion is answered with choices, never by "allowing a tool".
  function questionBox(conv, request, card) {
    const questions = Array.isArray(request.input?.questions) ? request.input.questions : [];
    const box = h('div', 'permission-box question-box'); box.setAttribute('role', 'group'); box.setAttribute('aria-label', 'Claude 的问题');
    const head = h('div', 'permission-head'); head.append(icon('help'), h('strong', '', questions.length > 1 ? `Claude 有 ${questions.length} 个问题` : 'Claude 有一个问题'));
    box.append(head);
    const fields = [];
    questions.forEach((item, index) => {
      const field = h('fieldset', 'question'); const legend = h('legend', '', item.question || `问题 ${index + 1}`);
      if (item.header) legend.prepend(h('span', 'question-tag', item.header));
      field.append(legend);
      const name = `${request.requestId}-${index}`;
      for (const option of item.options || []) {
        const label = h('label', 'question-option'); const input = h('input'); input.type = item.multiSelect ? 'checkbox' : 'radio'; input.name = name; input.value = option.label;
        const text = h('span', 'question-text'); text.append(h('strong', '', option.label)); if (option.description) text.append(h('small', '', option.description));
        label.append(input, text); field.append(label);
      }
      const other = h('input', 'question-other'); other.placeholder = '其他回答（可选）'; other.maxLength = 500; other.setAttribute('aria-label', '其他回答');
      field.append(other); box.append(field);
      fields.push({ item, field, other });
    });
    const actions = h('div', 'permission-actions');
    const submit = h('button', 'primary small', '提交回答'); submit.type = 'button';
    const skip = h('button', 'secondary small deny', '跳过这些问题'); skip.type = 'button';
    actions.append(submit, skip); box.append(actions);
    submit.addEventListener('click', () => {
      const answers = {};
      for (const { item, field, other } of fields) {
        const chosen = [...field.querySelectorAll('input:checked')].map(input => input.value);
        if (other.value.trim()) chosen.push(other.value.trim());
        if (chosen.length) answers[item.question] = item.multiSelect ? chosen : chosen[0];
      }
      if (!Object.keys(answers).length) return toast('请先选择或填写回答。');
      answerRequest(conv, box, card, { requestId: request.requestId, decision: 'answer', answers });
    });
    skip.addEventListener('click', () => answerRequest(conv, box, card, { requestId: request.requestId, decision: 'deny', message: '用户跳过了这些问题。' }));
    return box;
  }
  function answerRequest(conv, box, card, payload) {
    if (!sendSocket(conv, { type: 'permission', ...payload })) return toast('对话未连接，重新连接后再确认。');
    card.dataset.decision = payload.decision === 'answer' ? 'allow' : payload.decision;
    for (const button of box.querySelectorAll('button, input')) button.disabled = true;
    box.classList.add('answered');
  }
  function resolvePermission(requestId, decision, reason) {
    const entry = C.permissions.get(requestId);
    if (!entry) return;
    C.permissions.delete(requestId);
    entry.box.remove();
    const label = decision === 'allow' ? '已允许' : decision === 'answer' ? '已回答' : decision === 'deny' ? '已拒绝' : '已取消';
    entry.card.dataset.decision = decision || 'cancel';
    setToolState(entry.card, decision === 'allow' || decision === 'answer' ? 'running' : decision === 'deny' ? 'denied' : 'unknown',
      decision === 'allow' ? '已允许 · 运行中…' : decision === 'answer' ? '已回答' : label + (reason ? '：' + reason : ''));
    if (C === V) { indicator(); updateButtons(); }
  }

  /* ───────── turns, notices, goal ───────── */
  function endTurn(result) {
    C.stream = null;
    for (const entry of C.permissions.values()) entry.box.remove();
    C.permissions.clear();
    const stopped = C.interrupting || /abort|interrupt/i.test(result.terminal_reason || '');
    for (const card of C.tools.values()) if (['running', 'pending', 'waiting'].includes(card.dataset.state)) setToolState(card, 'unknown', stopped ? '已停止' : '未完成');
    const turn = ensureTurn();
    const meta = h('div', 'turn-meta');
    if (result.subtype === 'success' && !result.is_error) {
      const seconds = (result.duration_ms || 0) / 1000;
      meta.textContent = `用时 ${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} 秒` + (result.num_turns > 1 ? ` · ${result.num_turns} 步` : '');
    } else if (stopped) {
      meta.classList.add('stopped'); meta.textContent = '已停止生成';
    } else {
      meta.classList.add('error'); meta.textContent = '本轮未正常完成' + (result.subtype ? `（${result.subtype}）` : '') + (result.errors?.length ? '：' + result.errors.join('；') : '');
    }
    turn.assistant.append(meta);
    // stream-json reports neither "achieved" nor the Stop-hook verdict; say so instead of guessing.
    if (C.goal) setGoal({ ...C.goal, last_reason: '本轮已结束 · 结构化模式不回报是否达成' });
    C.interrupting = false; C.turn = null;
    const next = C.queuedTurns.shift();
    if (next) { C.turn = next; next.el.querySelector('.msg-user')?.classList.remove('queued'); next.el.querySelector('.queued-tag')?.remove(); }
    indicator();
  }
  function notice(text, kind = 'info') {
    const node = h('div', 'chat-notice ' + kind, text); (C.turn?.assistant || C.el).append(node);
  }
  function setGoal(goal) {
    if (C) C.goal = goal || null;
    if (C !== V) return;   // a background view keeps its goal; the banner shows the visible one
    const value = V?.goal || null;
    q('#goal-banner').classList.toggle('hidden', !value);
    if (!value) return;
    q('#goal-text').textContent = value.condition || '';
    q('#goal-meta').textContent = (value.iterations ? `已检查 ${value.iterations} 次` : '刚刚设定') + (value.last_reason ? ` · ${value.last_reason}` : '');
  }
  function indicator() {
    if (!C) return;
    C.el.querySelector('.typing')?.remove();
    // The indicator only joins an existing turn: between `result` and the idle state frame it must not open a new, empty turn.
    if (!C.turn || !busy(C) || C.permissions.size || (C.stream && Object.values(C.stream.blocks).some(record => record.type !== 'tool_use' && !record.done))) return;
    const node = h('div', 'typing'); node.append(h('span', 'typing-mark'), h('span', '', C.state?.activity === 'interrupting' || C.interrupting ? '正在停止…' : 'Claude 正在工作…'));
    C.turn.assistant.append(node); scheduleScroll();
  }
  function updateButtons() {
    const target = holder();
    const hasText = els.input.value.trim().length > 0 || target.attachments.length > 0;
    const writer = V?.state?.writer || 'web';
    const locked = Boolean(V) && writer !== 'web';
    const stop = Boolean(V) && busy(V);
    els.stop.classList.toggle('hidden', !stop);
    els.send.classList.toggle('hidden', stop && !hasText);
    els.send.disabled = !chat.available || !hasText || target.uploading > 0 || locked || (!V && Boolean(chat.creating));
    els.send.title = stop ? '加入队列（Claude 完成当前步骤后处理）' : '发送 (Enter)';
    els.stop.disabled = Boolean(V?.interrupting) || V?.state?.activity === 'interrupting';
    els.input.disabled = locked;
    const hint = q('#composer-hint');
    if (locked) hint.textContent = writer === 'terminal' ? '这段对话正在终端中进行 · 网页只读' : '正在交接…';
    else if (V?.permissions.size) hint.textContent = '等待你确认或回答';
    else if (target.uploading) hint.textContent = `正在上传 ${target.uploading} 个附件…`;
    else if (stop) hint.textContent = 'Esc 停止 · 可继续输入排队';
    else if (/^\/goal\b/.test(els.input.value)) hint.textContent = '/goal <完成条件> 设定目标 · /goal clear 清除';
    else hint.textContent = sendKey() === 'mod-enter' ? 'Ctrl Enter 发送 · Enter 换行' : 'Enter 发送 · Shift Enter 换行';
  }
  // Banners above the composer: connection loss, terminal ownership, last error.
  function updateBanners() {
    const bar = q('#chat-status-bar'); bar.replaceChildren();
    const conv = V; if (!conv) { bar.classList.add('hidden'); return; }
    const writer = conv.state?.writer || 'web';
    const add = (kind, text, buttons = []) => {
      const row = h('div', 'status-line ' + kind); row.append(icon(kind === 'error' ? 'alert' : kind === 'terminal' ? 'terminal' : 'info'), h('span', '', text));
      for (const [label, run, id] of buttons) { const button = h('button', 'text-button', label); button.type = 'button'; if (id) button.id = id; button.addEventListener('click', run); row.append(button); }
      bar.append(row);
    };
    if (!chat.available && chat.unavailableReason) add('error', '对话暂时不可用：' + unavailableText(), chat.checking ? [] : [['重试', () => checkCapabilities({ recheck: true }), 'chat-caps-retry']]);
    else if (!chat.available) add('info', '正在检查对话功能…');
    else if (conv.lost) add('warn', conv.lost, conv.socket ? [] : [['立即重连', () => { conv.retry = 0; connect(conv); }, 'chat-reconnect']]);
    else if (conv.connecting && conv.loaded) add('info', '正在同步…');
    if (writer === 'terminal') add('terminal', '这段对话正在原生终端中继续。网页只读，避免两个进程同时写入同一份记录。',
      [['打开终端', () => conv.state?.terminalSessionId && activate(conv.state.terminalSessionId), 'chat-goto-terminal'], ['收回到对话', () => reclaim(conv), 'chat-reclaim']]);
    else if (writer === 'transferring') add('info', '正在交接：等待旧的 Claude 进程退出…');
    if (conv.state?.error && writer === 'web') add('error', conv.state.error.message + (conv.state.process === 'none' ? ' 再次发送会重试。' : ''));
    bar.classList.toggle('hidden', !bar.children.length);
  }

  // Send shortcut from the settings window (通用 → 发送消息): 'enter' (default) or 'mod-enter'.
  const sendKey = () => (typeof SettingsUI !== 'undefined' ? SettingsUI.pref('sendKey') : 'enter');

  /* ───────── sending (outbox with uuid acknowledgement) ───────── */
  function titleFrom(text) {
    const line = text.replace(/^\/[\w:.-]+\s*/, '').split('\n').find(part => part.trim()) || text;
    const trimmed = line.trim().replace(/\s+/g, ' ');
    return (trimmed.length > 36 ? trimmed.slice(0, 35) + '…' : trimmed) || '新对话';
  }
  async function submit() {
    closeMenus();
    const target = holder();
    const text = els.input.value.replace(/\s+$/, '');
    const attachments = target.attachments.filter(item => item.status === 'ready');
    if (!text.trim() && !attachments.length) return;
    // Dialog commands of the terminal (/context, /mcp, /config …) open a window instead of being sent.
    const windowCommand = /^\/([a-z]+)\s*$/.exec(text.trim());
    if (windowCommand && typeof SettingsUI !== 'undefined' && WINDOW_COMMANDS[windowCommand[1]]) {
      els.input.value = ''; holder().draft = ''; persistDraft(holder()); autosize(); updateButtons();
      WINDOW_COMMANDS[windowCommand[1]](); return;
    }
    if (!chat.available) { applyAvailability(); toast(chat.unavailableReason ? '对话暂时不可用，消息没有发送（草稿已保留）：' + chat.unavailableReason : '正在检查对话功能，请稍候再发送。'); return; }
    if (target.uploading) return toast('附件仍在上传，请稍候。');
    if (target.attachments.some(item => item.status === 'error')) return toast('有附件上传失败，请移除后再发送。');
    if (attachments.length > MAX_ATTACHMENTS) return toast(`一次最多发送 ${MAX_ATTACHMENTS} 个附件。`);
    if (V && (V.state?.writer || 'web') !== 'web') return toast('这段对话正在终端中进行，请先收回到对话。');
    const entry = { uuid: crypto.randomUUID(), text, attachments: attachments.map(({ name, path, size, mime, previewUrl }) => ({ name, path, size, mime, previewUrl })), status: 'queued', at: Date.now() };
    if (!V) {
      // The conversation is created on the first successful submit, so blank drafts never become entries.
      // One creation at a time (Enter and the button both end here); the draft stays until it succeeds.
      if (chat.creating) return;
      const creation = { authEpoch: state.authEpoch, account: chat.account, generation: state.generation, controller: new AbortController() };
      chat.creating = creation; els.send.disabled = true;
      const live = () => chat.creating === creation && liveLogin(creation);
      const submittedInput = els.input.value;
      const submittedSettings = JSON.stringify(chat.draftSettings);
      const submittedAttachments = NEW.attachments.map(item => item.id).join(',');
      NEW.draft = submittedInput; persistDraft(NEW);
      try {
        // Permission mode: only an explicit choice is sent. Without one the server reads the default in force
        // in this folder when it creates the conversation, so a value read earlier for another folder (or a
        // read still in flight / failed) can never become this conversation's mode.
        const session = await api('/api/sessions', { method: 'POST', signal: creation.controller.signal, json: { kind: 'chat', name: chat.draftSettings.name || titleFrom(text || attachments[0]?.name || '新对话'), directory: chat.draftSettings.project || '',
          model: chat.draftSettings.model || undefined, permissionMode: chat.draftSettings.permissionModeChosen ? chat.draftSettings.permissionMode : undefined, effortLevel: chat.draftSettings.effortLevel || undefined } });
        if (!live()) return;
        // A newer view or draft belongs to the user now; keep it while the submitted message starts in the background.
        const sameDraft = !V && state.generation === creation.generation && els.input.value === submittedInput
          && JSON.stringify(chat.draftSettings) === submittedSettings && NEW.attachments.map(item => item.id).join(',') === submittedAttachments;
        if (sameDraft) {
          NEW.draft = ''; NEW.attachments = []; persistDraft(NEW); els.input.value = ''; chat.draftSettings.name = '';
          // An explicit permission choice belongs to that conversation; the next one starts from its folder's default.
          chat.draftSettings.permissionMode = null; chat.draftSettings.permissionModeChosen = false;
        }
        const conv = convFor(session);
        conv.outbox.set(entry.uuid, entry); persistOutbox(conv);
        await refreshSessions();
        if (!live()) return;
        if (sameDraft && state.generation === creation.generation && !V && !els.input.value) activate(session.id);
        else connect(conv);
      } catch (error) { if (live() && error.name !== 'AbortError') toast(error.message); }
      finally { if (chat.creating === creation) { chat.creating = null; if (liveLogin(creation)) updateButtons(); } }
      return;
    }
    const conv = V;
    els.input.value = ''; conv.draft = ''; conv.attachments = []; persistDraft(conv); renderAttachments(); autosize();
    conv.outbox.set(entry.uuid, entry); persistOutbox(conv);
    conv.stick = true;
    renderOutbox(conv); flushOutbox(conv); scrollToBottom(true); updateButtons();
  }
  function persistOutbox(conv) {
    const pending = [...conv.outbox.values()].filter(item => item.status !== 'sent').map(({ uuid, text, attachments, at }) => ({ uuid, text, at, attachments: attachments.map(({ name, path, size, mime }) => ({ name, path, size, mime })) }));
    save('outbox:' + conv.id, pending.length ? pending : undefined);
  }
  function renderOutbox(conv) {
    withView(conv, () => {
      for (const item of conv.outbox.values()) {
        if (item.status === 'sent') continue;
        let wrap = conv.el.querySelector(`.msg-user[data-uuid="${CSS.escape(item.uuid)}"]`);
        if (!wrap) wrap = userBubble(item.text, item.attachments, item.uuid, busy(conv));
        paintOutbox(wrap, conv, item);
      }
    });
  }
  function paintOutbox(wrap, conv, item) {
    wrap.querySelector('.send-state')?.remove();
    wrap.classList.toggle('failed', item.status === 'failed');
    wrap.classList.toggle('sending', item.status === 'sending' || item.status === 'queued');
    if (item.status === 'sent') return;
    const line = h('div', 'send-state');
    if (item.status === 'failed') {
      line.append(icon('alert'), h('span', '', '发送失败：' + (item.error || '未知原因')));
      const retry = h('button', 'text-button', '重试'); retry.type = 'button';
      const edit = h('button', 'text-button', '改为草稿'); edit.type = 'button';
      retry.addEventListener('click', () => { setOutbox(conv, item, 'queued'); flushOutbox(conv); });
      edit.addEventListener('click', () => {
        conv.outbox.delete(item.uuid); persistOutbox(conv); wrap.closest('.turn')?.remove();
        if (conv === V) { els.input.value = item.text; conv.attachments = item.attachments.map(file => ({ ...file, id: crypto.randomUUID(), status: 'ready' })); renderAttachments(); autosize(); updateButtons(); els.input.focus(); scheduleDraftSave(); }
      });
      line.append(retry, edit);
    } else line.append(h('span', 'send-dot'), h('span', '', conv.synced ? '发送中…' : '等待连接，连接后自动发送'));
    wrap.append(line);
  }
  function setOutbox(conv, item, status, error) {
    item.status = status; item.error = error || '';
    clearTimeout(item.timer);
    if (status === 'sent') { conv.outbox.delete(item.uuid); persistOutbox(conv); }
    const wrap = conv.el.querySelector(`.msg-user[data-uuid="${CSS.escape(item.uuid)}"]`);
    if (wrap) { if (status === 'sent') markSent(wrap); else paintOutbox(wrap, conv, item); }
  }
  function markSent(wrap) { wrap.classList.remove('sending', 'failed'); wrap.querySelector('.send-state')?.remove(); }
  function flushOutbox(conv) {
    if (!conv.synced) return;
    for (const item of conv.outbox.values()) {
      if (item.status !== 'queued') continue;
      const payload = { type: 'user', uuid: item.uuid, text: item.text, attachments: item.attachments.map(({ name, path, size, mime }) => ({ name, path, size, mime })) };
      if (!sendSocket(conv, payload)) return;
      setOutbox(conv, item, 'sending');
      // Same uuid on retry: the backend acknowledges a duplicate instead of sending it twice.
      item.timer = setTimeout(() => { if (item.status === 'sending') setOutbox(conv, item, 'failed', '没有收到后端确认，可安全重试'); }, ACK_TIMEOUT);
    }
  }
  function onAck(conv, data) {
    const item = conv.outbox.get(data.uuid);
    if (!item) return;
    if (data.ok) { setOutbox(conv, item, 'sent'); if (conv === V) updateButtons(); }
    else setOutbox(conv, item, 'failed', data.error);
  }
  function interrupt() {
    if (!V || !busy(V) || V.interrupting) return;
    if (sendSocket(V, { type: 'interrupt' })) { V.interrupting = true; withView(V, indicator); updateButtons(); }
    else toast('对话未连接，重新连接后再停止。');
  }

  /* ───────── model / permission: only what the backend confirms ───────── */
  function requestControl(op, value) {
    if (!V) {   // welcome page: chosen settings are sent when the conversation is created
      if (op === 'set_model') chat.draftSettings.model = value;
      else if (op === 'set_effort') chat.draftSettings.effortLevel = value;
      else { chat.draftSettings.permissionMode = value; chat.draftSettings.permissionModeChosen = true; }
      updateChips(); return;
    }
    const conv = V;
    if (conv.pendingControl) return toast('上一个设置仍在等待确认。');
    const requestId = crypto.randomUUID();
    if (!sendSocket(conv, { type: 'control', requestId, op, value })) return toast('对话未连接，设置没有发送。');
    conv.pendingControl = { requestId, op, value };
    updateChips();
  }
  function onControlResult(conv, data) {
    if (conv.pendingControl?.requestId !== data.requestId) return;
    conv.pendingControl = null;
    if (data.state) applyState(conv, data.state, false);
    if (!data.ok && conv === V) toast('设置没有生效：' + (data.error || '未知原因'));
    if (conv === V) updateChips();
  }
  function cancelControl(conv, message) {
    conv.pendingControl = null;
    if (conv === V) { toast(message); updateChips(); }
  }
  function updateChips() {
    const conv = V;
    const pending = conv?.pendingControl;
    const model = conv ? conv.state?.model || conv.session?.model || 'default' : chat.draftSettings.model || 'default';
    const draft = conv ? null : draftMode();
    const mode = conv ? conv.state?.permissionMode || conv.session?.permissionMode || 'default' : draft.mode || 'default';
    const modelInfo = (chat.catalog?.models || []).find(item => item.value === model || item.resolvedModel === model);
    const modelChip = q('#composer-model'); const modeChip = q('#composer-permission');
    // Only the effort Claude Code reports as in force is shown as such; a stored choice waits for the next start.
    const effort = effortView(conv);
    const effortText = typeof SettingsUI === 'undefined' ? '' : effort.effective ? ' · ' + (SettingsUI.EFFORT_LABELS[effort.effective] || effort.effective)
      : effort.chosen ? ' · ' + (SettingsUI.EFFORT_LABELS[effort.chosen] || effort.chosen) + '（待启动）' : '';
    q('#composer-model-label').textContent = pending && ['set_model', 'set_effort'].includes(pending.op) ? '切换中…' : (modelInfo ? modelInfo.displayName : model === 'default' ? '默认模型' : model) + effortText;
    const modeInfo = PERMISSION_MODES.find(item => item.value === mode);
    const draftLabel = draft && !draft.mode ? (draft.state === 'error' ? '文件夹默认' : '读取默认…') : null;
    q('#composer-permission-label').textContent = pending?.op === 'set_permission_mode' ? '切换中…' : draftLabel || (modeInfo ? modeInfo.label : mode);
    modeChip.dataset.mode = mode;
    modelChip.classList.toggle('pending', pending?.op === 'set_model' || pending?.op === 'set_effort'); modeChip.classList.toggle('pending', pending?.op === 'set_permission_mode');
    modelChip.title = pending?.op === 'set_model' ? `正在等待 Claude Code 确认切换到 ${pending.value}` : '模型' + (conv ? '（以后端确认的状态为准）' : '');
    const where = '/workspace' + (chat.draftSettings.project ? '/' + chat.draftSettings.project : '');
    modeChip.title = pending?.op === 'set_permission_mode' ? `正在等待 Claude Code 确认切换到 ${PERMISSION_MODES.find(item => item.value === pending.value)?.label || pending.value}`
      : conv ? '权限模式（以后端确认的状态为准）'
      : draft.state === 'chosen' ? '权限模式（你为这段新对话选择的）'
      : draft.state === 'default' ? `权限模式：${where} 的默认值；创建对话时会在该文件夹重新确认`
      : draft.state === 'error' ? `没有读到 ${where} 的默认权限；创建对话时会在该文件夹再读一次，读不到就不创建`
      : `正在读取 ${where} 的默认权限；现在发送也会按该文件夹的默认值创建`;
    const locked = Boolean(conv) && (conv.state?.writer || 'web') !== 'web';
    modelChip.disabled = !chat.available || Boolean(pending) || locked; modeChip.disabled = !chat.available || Boolean(pending) || locked;
    const project = conv ? conv.session.directory : chat.draftSettings.project;
    q('#composer-project-label').textContent = project ? project.split('/').pop() : 'workspace';
    q('#composer-project').title = '工作文件夹：/workspace' + (project ? '/' + project : '') + (conv ? '（对话创建后不可更改）' : '');
    q('#composer-project').disabled = !chat.available || Boolean(conv);
  }

  /* ───────── attachments ───────── */
  async function ensureAttachDir() {
    if (chat.attachDirReady) return;
    try { await api('/api/folders', { method: 'POST', json: { path: ATTACH_DIR } }); }
    catch (error) { if (![400, 409, 500].includes(error.status) && !/已存在|exist/i.test(error.message)) throw error; }
    chat.attachDirReady = true;
  }
  function safeName(name) { return name.replace(/[\\/\0]/g, '_').replace(/^\.+/, '_').slice(-120) || 'file'; }
  async function addFiles(files) {
    if (!chat.available) return toast('对话模式尚未接通，附件需要在终端中上传。');
    if (V && (V.state?.writer || 'web') !== 'web') return toast('这段对话正在终端中进行，网页暂不能添加附件。');
    // Attachments belong to the conversation that was open when they were added.
    const target = holder();
    for (const file of files) {
      if (target.attachments.length >= MAX_ATTACHMENTS) { toast(`一次最多附带 ${MAX_ATTACHMENTS} 个文件。`); break; }
      if (file.size > MAX_ATTACHMENT) { toast(`${file.name} 超过 50 MB，请改用文件栏上传。`); continue; }
      const name = file.name || `image-${Date.now()}.png`;
      const item = { id: crypto.randomUUID(), name, size: file.size, mime: file.type || 'application/octet-stream', status: 'uploading',
        previewUrl: file.type?.startsWith('image/') ? URL.createObjectURL(file) : '' };
      target.attachments.push(item); target.uploading++; if (holder() === target) { renderAttachments(); updateButtons(); }
      try {
        await ensureAttachDir();
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const relative = `${ATTACH_DIR}/${stamp}-${item.id.slice(0, 6)}-${safeName(name)}`;
        await api('/api/file?path=' + encodeURIComponent(relative), { method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
        item.path = relative; item.status = 'ready';   // workspace-relative; the backend resolves it under its root
      } catch (error) { item.status = 'error'; item.error = error.message; toast(`${name} 上传失败：${error.message}`); }
      finally { target.uploading--; persistDraft(target); if (holder() === target) { renderAttachments(); updateButtons(); } }
    }
  }
  function renderAttachments() {
    const target = holder();
    const row = q('#composer-attachments'); row.replaceChildren();
    row.classList.toggle('hidden', !target.attachments.length);
    for (const item of target.attachments) {
      const chip = h('div', 'attachment ' + item.status);
      if (item.previewUrl) { const img = h('img'); img.src = item.previewUrl; img.alt = ''; chip.append(img); }
      else { const glyph = h('span', 'attachment-icon'); glyph.append(icon(/\.(png|jpe?g|gif|webp)$/i.test(item.name) ? 'image' : 'file')); chip.append(glyph); }
      const text = h('div', 'attachment-text'); text.append(h('strong', '', item.name), h('small', '', item.status === 'uploading' ? '上传中…' : item.status === 'error' ? '上传失败' : formatSize(item.size || 0)));
      const remove = h('button', 'attachment-remove'); remove.type = 'button'; remove.setAttribute('aria-label', `移除 ${item.name}`); remove.append(icon('close'));
      remove.addEventListener('click', () => { target.attachments = target.attachments.filter(other => other !== item); if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); persistDraft(target); renderAttachments(); updateButtons(); });
      chip.title = item.path ? '/workspace/' + item.path : item.error || item.name;
      chip.append(text, remove); row.append(chip);
    }
  }
  const formatSize = size => size < 1024 ? `${size} B` : size < 1048576 ? `${(size / 1024).toFixed(0)} KB` : `${(size / 1048576).toFixed(1)} MB`;

  /* ───────── menus: commands, model, permission, project ───────── */
  function commandGroups() {
    const catalog = chat.catalog || {};
    const hidden = new Set(catalog.terminalCommands || []);
    const skills = new Set(catalog.skills || []);
    const items = (catalog.commands || []).filter(command => command?.name && !command.name.startsWith('__') && !hidden.has(command.name) && !WINDOW_COMMANDS[command.name]).map(command => {
      const group = command.name.startsWith('mcp__') ? 'MCP' : command.name.includes(':') ? '插件' : skills.has(command.name) ? '技能' : command.builtin ? '内置命令' : '自定义命令';
      return { ...command, group };
    });
    if (typeof SettingsUI !== 'undefined') for (const name of Object.keys(WINDOW_COMMANDS)) items.push({ name, description: '在窗口中打开：' + WINDOW_LABELS[name], group: '窗口', builtin: true });
    return items;
  }
  function openCommandMenu(filter = '') {
    const menu = q('#command-menu');
    const all = commandGroups();
    const term = filter.toLowerCase();
    const order = ['内置命令', '窗口', '技能', '插件', 'MCP', '自定义命令'];
    chat.commandItems = all.filter(item => !term || item.name.toLowerCase().includes(term) || (GLOSS[item.name] || '').includes(filter) || (item.description || '').toLowerCase().includes(term))
      .sort((a, b) => (a.name.toLowerCase().startsWith(term) ? 0 : 1) - (b.name.toLowerCase().startsWith(term) ? 0 : 1) || order.indexOf(a.group) - order.indexOf(b.group) || a.name.localeCompare(b.name));
    chat.commandIndex = 0; menu.replaceChildren();
    if (!chat.catalog) menu.append(h('p', 'menu-empty', '正在读取当前环境支持的命令…'));
    else if (chat.catalog.error && !all.length) menu.append(h('p', 'menu-empty', '读取命令失败：' + chat.catalog.error));
    else if (!chat.commandItems.length) menu.append(h('p', 'menu-empty', `没有匹配“/${filter}”的命令、技能或插件。`));
    let group = '';
    chat.commandItems.slice(0, 80).forEach((item, index) => {
      if (!term && item.group !== group) { group = item.group; menu.append(h('div', 'menu-group', group)); }
      const row = h('button', 'menu-item command' + (index === 0 ? ' selected' : '')); row.type = 'button'; row.setAttribute('role', 'option'); row.dataset.index = index;
      const glyph = h('span', 'menu-glyph'); glyph.append(icon(item.group === '技能' ? 'book' : item.group === '插件' ? 'puzzle' : item.group === 'MCP' ? 'server' : item.group === '窗口' ? 'cube' : item.name === 'goal' ? 'target' : 'slash'));
      const text = h('span', 'menu-text');
      const name = h('strong', '', '/' + item.name); const hint = ARG_HINTS[item.name] || item.argumentHint; if (hint) name.append(h('em', '', ' ' + hint));
      text.append(name, h('small', '', GLOSS[item.name] ? `${GLOSS[item.name]} · ${item.description || ''}` : (item.description || '')));
      row.append(glyph, text, h('span', 'menu-badge', item.group));
      row.addEventListener('mousedown', event => event.preventDefault());
      row.addEventListener('click', () => chooseCommand(item));
      menu.append(row);
    });
    const catalog = chat.catalog || {};
    const footer = h('div', 'menu-footer', chat.catalog ? `来自当前环境 · ${all.length} 个命令 · ${(catalog.skills || []).length} 个技能 · ${(catalog.plugins || []).length} 个插件` : '');
    menu.append(footer);
    showMenu('command', menu, q('#composer-commands'));
  }
  function chooseCommand(item) {
    els.input.value = `/${item.name} ` + els.input.value.replace(/^\/\S*\s?/, '');
    closeMenus(); els.input.focus(); autosize(); updateButtons(); scheduleDraftSave();
    els.input.setSelectionRange(els.input.value.length, els.input.value.length);
  }
  function moveCommand(step) {
    const rows = [...q('#command-menu').querySelectorAll('.menu-item')]; if (!rows.length) return;
    chat.commandIndex = (chat.commandIndex + step + rows.length) % rows.length;
    rows.forEach((row, index) => row.classList.toggle('selected', index === chat.commandIndex));
    rows[chat.commandIndex].scrollIntoView({ block: 'nearest' });
  }
  function optionMenu(kind, anchor, items, current, onChoose, note) {
    const menu = q('#option-menu'); menu.replaceChildren();
    for (const item of items) {
      const row = h('button', 'menu-item' + (item.value === current ? ' selected' : '')); row.type = 'button'; row.setAttribute('role', 'menuitemradio'); row.setAttribute('aria-checked', String(item.value === current));
      const text = h('span', 'menu-text'); text.append(h('strong', '', item.label)); if (item.hint) text.append(h('small', '', item.hint));
      const check = h('span', 'menu-check'); if (item.value === current) check.append(icon('check'));
      row.append(text, check); row.disabled = Boolean(item.disabled);
      row.addEventListener('click', () => { closeMenus(); if (item.value !== current) onChoose(item.value); });
      menu.append(row);
    }
    if (!items.length) menu.append(h('p', 'menu-empty', '暂无可选项。'));
    if (note) menu.append(h('div', 'menu-footer', note));
    showMenu(kind, menu, anchor);
  }
  // chosen: this conversation's own effort (null = follow the default); effective: what the running Claude Code
  // reports in force (get_settings.applied.effort), null when no process is running; afterRestart: the default
  // could not be restored in this process, so the effective value stays until the next start.
  function effortView(conv) {
    if (!conv) return { chosen: chat.draftSettings.effortLevel || null, effective: null, afterRestart: false, draft: true };
    const live = conv.state?.process === 'running';
    return { chosen: conv.state?.effortLevel || null, effective: live ? conv.state?.effectiveEffort || null : null, afterRestart: live && Boolean(conv.state?.effortAfterRestart), draft: false };
  }
  function effortSummary(effort) {
    const label = value => SettingsUI.EFFORT_LABELS[value] || value;
    if (effort.draft) return effort.chosen ? `${label(effort.chosen)} · 新对话启动时应用` : '跟随默认设置';
    if (effort.afterRestart) return `当前生效：${label(effort.effective || '未知')}；下次启动后跟随默认`;
    if (effort.chosen && effort.effective && effort.effective !== effort.chosen) return `已选${label(effort.chosen)}，Claude Code 当前生效：${label(effort.effective)}`;
    if (effort.chosen && effort.effective) return `当前生效：${label(effort.effective)} · 仅本次对话`;
    if (effort.chosen) return `${label(effort.chosen)} · 下次启动对话时应用`;
    if (effort.effective) return `跟随默认 · 当前生效：${label(effort.effective)}`;
    return '跟随默认设置';
  }
  // Thinking effort of this conversation (low → max), next to the model choice; confirmed by Claude Code.
  function appendEffortSlider(model) {
    if (typeof SettingsUI === 'undefined') return;
    const menu = q('#option-menu');
    const view = effortView(V); const effort = view.chosen;
    const box = h('div', 'menu-effort');
    const summary = h('small', '', effortSummary(view)); summary.dataset.effortSummary = '';
    const head = h('div', 'menu-effort-head'); head.append(h('strong', '', '思考强度'), summary);
    const levels = SettingsUI.effortLevels(model);
    const slider = SettingsUI.effortSlider(levels, view.effective || effort || 'high', value => { closeMenus(); requestControl('set_effort', value); }, { disabled: Boolean(V?.pendingControl) });
    const reset = h('button', 'text-button', '跟随默认'); reset.type = 'button'; reset.disabled = !effort;
    reset.addEventListener('click', () => { closeMenus(); requestControl('set_effort', null); });
    head.append(reset); box.append(head, slider);
    menu.append(box);
  }
  function showMenu(kind, menu, anchor) {
    closeMenus(kind === 'command' ? 'command' : null);
    chat.menu = { kind, menu, anchor };
    menu.classList.remove('hidden'); anchor?.setAttribute('aria-expanded', 'true');
    if (kind !== 'command') {
      const box = anchor.getBoundingClientRect(); const form = els.composer.getBoundingClientRect();
      menu.style.left = Math.max(0, Math.min(box.left - form.left, form.width - 300)) + 'px';
      menu.querySelector('.menu-item:not(:disabled)')?.focus();
    }
  }
  function closeMenus(except) {
    for (const id of ['#command-menu', '#option-menu']) {
      const menu = q(id); if (except === 'command' && id === '#command-menu') continue; menu?.classList.add('hidden');
    }
    for (const id of ['#composer-commands', '#composer-model', '#composer-permission', '#composer-project']) q(id)?.setAttribute('aria-expanded', 'false');
    if (!except) chat.menu = null;
  }
  function modelItems() {
    const models = chat.catalog?.models || [];
    return models.map(model => ({ value: model.value, label: model.displayName || model.value, hint: model.description || '' }));
  }
  function permissionItems() {
    const allowed = chat.catalog?.permissionModes;
    return PERMISSION_MODES.filter(mode => !allowed || allowed.includes(mode.value));
  }
  async function projectItems() {
    const items = [{ value: '', label: 'workspace', hint: '/workspace（项目根目录）' }];
    try {
      const data = await api('/api/files?path=');
      for (const entry of data.entries) if (entry.type === 'directory' && !entry.name.startsWith('.')) items.push({ value: entry.name, label: entry.name, hint: '/workspace/' + entry.name });
    } catch { /* keep root */ }
    if (state.directory && !items.some(item => item.value === state.directory)) items.push({ value: state.directory, label: state.directory.split('/').pop(), hint: '/workspace/' + state.directory + '（文件栏当前位置）' });
    return items;
  }

  /* ───────── history dialog: open = locate the one conversation for a transcript ───────── */
  async function openHistory() {
    if (!chat.available) return toast('对话模式尚未接通，可在终端中用“恢复历史”。');
    const dialog = q('#history-dialog'); const list = q('#history-list');
    list.replaceChildren(h('p', 'menu-empty', '正在读取历史对话…')); q('#history-filter').value = '';
    dialog.showModal();
    try {
      const data = await api('/api/chat/transcripts');
      chat.transcripts = data.transcripts || [];
      renderHistory();
    } catch (error) { list.replaceChildren(h('p', 'menu-empty', '读取失败：' + error.message)); }
  }
  function renderHistory() {
    const list = q('#history-list'); list.replaceChildren();
    const term = q('#history-filter').value.trim().toLowerCase();
    const rows = (chat.transcripts || []).filter(item => !term || `${item.title} ${item.directory}`.toLowerCase().includes(term));
    if (!rows.length) list.append(h('p', 'menu-empty', term ? '没有匹配的历史对话。' : '这个工作区还没有保存的 Claude 对话。'));
    for (const item of rows) {
      const row = h('button', 'history-item'); row.type = 'button'; row.dataset.transcript = item.id;
      const text = h('span', 'history-text'); text.append(h('strong', '', item.title || '未命名对话'),
        h('small', '', `${item.directory ? item.directory : 'workspace'} · ${item.updatedAt ? new Date(item.updatedAt).toLocaleString() : ''}${item.messageCount ? ' · ' + item.messageCount + ' 条消息' : ''}`));
      const tag = item.conversationId ? (item.archived ? '已归档 · 恢复并打开' : '已在列表 · 打开') : '继续';
      row.append(icon('chat'), text, h('span', 'history-open' + (item.conversationId ? ' linked' : ''), tag));
      row.addEventListener('click', () => openTranscript(item, row));
      list.append(row);
    }
  }
  async function openTranscript(item, row) {
    if (row.disabled) return;
    row.disabled = true;
    try {
      // Idempotent on the server: repeated or concurrent opens return the same conversation.
      const session = await api('/api/chat/open', { method: 'POST', json: { transcript: item.id } });
      q('#history-dialog').close(); await refreshSessions(); activate(session.id);
      if (session.existing) toast('这段对话已在列表中，已为你切换过去。');
    } catch (error) { toast(error.message); }
    finally { row.disabled = false; }
  }

  /* ───────── terminal handoff ───────── */
  async function handoff() {
    const conv = V; if (!conv) return;
    if (!await uiConfirm('在原生终端中继续这个对话？\n\n网页里的 Claude 进程会先停止并等待它完全退出，然后终端里运行 claude --resume 接着同一段对话。交接期间网页只读，之后可以“收回到对话”。')) return;
    try {
      const data = await api(`/api/chat/${conv.id}/handoff`, { method: 'POST', json: { to: 'terminal' } });
      await refreshSessions(); activate(data.terminal.id);
    } catch (error) { toast('交接失败：' + error.message); }
  }
  async function reclaim(conv) {
    if (!await uiConfirm('收回到对话？\n\n终端里的 Claude 会被结束，并等待它完全退出后，网页才会继续写入这段对话。')) return;
    try {
      await api(`/api/chat/${conv.id}/handoff`, { method: 'POST', json: { to: 'web' } });
      await refreshSessions(); toast('已收回到对话。');
      if (conv !== V) activate(conv.id); else { conv.epoch = ''; conv.cursor = 0; connect(conv); }
    } catch (error) { toast('收回失败：' + error.message); }
  }

  /* ───────── scrolling & input sizing ───────── */
  function scheduleScroll() { if (V?.stick) requestAnimationFrame(() => scrollToBottom(false)); updateJump(); }
  function scrollToBottom(force) {
    if (!V || (!force && !V.stick)) return;
    els.scroll.scrollTop = els.scroll.scrollHeight;
  }
  function updateJump() {
    const jump = q('#chat-jump');
    const show = Boolean(V) && !V.stick;
    jump.classList.toggle('hidden', !show);
    jump.classList.toggle('attention', show && Boolean(V?.permissions.size));
    jump.title = V?.permissions.size ? '有待确认的操作 · 回到最新' : '回到最新消息';
  }
  function autosize() {
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 260) + 'px';
  }

  /* ───────── wiring ───────── */
  function setup() {
    Object.assign(els, { composer: q('#composer'), input: q('#composer-input'), send: q('#composer-send'), stop: q('#composer-stop'),
      host: q('#chat-thread'), scroll: q('#chat-scroll'), unavailable: q('#chat-unavailable') });
    els.composer.addEventListener('submit', event => { event.preventDefault(); submit(); });
    els.input.addEventListener('input', () => {
      autosize(); updateButtons(); scheduleDraftSave();
      const match = /^\/([\w:.-]*)$/.exec(els.input.value);
      if (match && chat.available) openCommandMenu(match[1]);
      else if (chat.menu?.kind === 'command' && !/^\/[\w:.-]*$/.test(els.input.value)) closeMenus();
    });
    els.input.addEventListener('keydown', event => {
      const commandOpen = chat.menu?.kind === 'command' && !q('#command-menu').classList.contains('hidden');
      if (commandOpen && ['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); moveCommand(event.key === 'ArrowDown' ? 1 : -1); return; }
      if (commandOpen && ['Enter', 'Tab'].includes(event.key) && chat.commandItems.length) {
        const item = chat.commandItems[chat.commandIndex];
        // Enter on an exact, complete command sends it; otherwise Enter/Tab completes the highlighted one.
        if (!(event.key === 'Enter' && els.input.value.trim() === '/' + item.name)) { event.preventDefault(); chooseCommand(item); return; }
        closeMenus();
      }
      if (event.key === 'Escape') { if (chat.menu) { event.preventDefault(); closeMenus(); return; } if (busy(V)) { event.preventDefault(); interrupt(); return; } }
      if (event.key === 'Enter' && !event.isComposing && !event.altKey) {
        const modifier = event.ctrlKey || event.metaKey;
        if (sendKey() === 'mod-enter' ? modifier : !event.shiftKey && !modifier) { event.preventDefault(); submit(); }
      }
    });
    els.input.addEventListener('paste', event => {
      const files = [...(event.clipboardData?.files || [])];
      if (!files.length) return;
      event.preventDefault(); event.stopPropagation();
      addFiles(files.map(file => file.name && file.name !== 'image.png' ? file : new File([file], `image-${Date.now()}.${(file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: file.type })));
    });
    els.stop.addEventListener('click', interrupt);
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented || !busy(V) || chat.menu || document.querySelector('dialog[open]')) return;
      if (q('#chat-panel').classList.contains('hidden')) return;
      event.preventDefault(); interrupt();
    });
    q('#composer-attach').addEventListener('click', () => q('#composer-file').click());
    q('#composer-file').addEventListener('change', event => { addFiles([...event.target.files]); event.target.value = ''; });
    q('#composer-commands').addEventListener('click', () => {
      if (chat.menu?.kind === 'command') return closeMenus();
      if (!els.input.value.startsWith('/')) { els.input.value = '/' + els.input.value; autosize(); }
      els.input.focus(); openCommandMenu((/^\/([\w:.-]*)/.exec(els.input.value) || [])[1] || '');
    });
    q('#composer-model').addEventListener('click', event => {
      if (chat.menu?.kind === 'model') return closeMenus();
      const current = V ? V.state?.model || V.session?.model || 'default' : chat.draftSettings.model || 'default';
      optionMenu('model', event.currentTarget, modelItems(), current, value => requestControl('set_model', value), V ? '切换需要 Claude Code 确认；未确认前保持原模型。' : '');
      appendEffortSlider(current);
    });
    q('#composer-permission').addEventListener('click', event => {
      if (chat.menu?.kind === 'permission') return closeMenus();
      const current = V ? V.state?.permissionMode || V.session?.permissionMode || 'default' : draftMode().mode;
      optionMenu('permission', event.currentTarget, permissionItems(), current, value => requestControl('set_permission_mode', value), V ? '切换需要 Claude Code 确认；被拒绝或超时会保持原设置。' : '');
    });
    q('#composer-project').addEventListener('click', async event => {
      if (chat.menu?.kind === 'project') return closeMenus();
      const anchor = event.currentTarget;
      optionMenu('project', anchor, await projectItems(), chat.draftSettings.project, value => { setDraftProject(value); updateChips(); });
    });
    q('#option-menu').addEventListener('keydown', event => {
      const rows = [...q('#option-menu').querySelectorAll('.menu-item:not(:disabled)')];
      const index = rows.indexOf(document.activeElement);
      if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); rows[(index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus(); }
      if (event.key === 'Escape') { event.preventDefault(); const anchor = chat.menu?.anchor; closeMenus(); anchor?.focus(); }
    });
    document.addEventListener('mousedown', event => {
      if (chat.menu && !q('#command-menu').contains(event.target) && !q('#option-menu').contains(event.target) && !chat.menu.anchor?.contains(event.target) && event.target !== els.input) closeMenus();
    });
    // Reading older output: new tokens never pull the view down until the reader returns to the bottom.
    els.scroll.addEventListener('scroll', () => {
      if (!V) return;
      V.stick = els.scroll.scrollHeight - els.scroll.scrollTop - els.scroll.clientHeight < 80;
      V.scrollTop = els.scroll.scrollTop; updateJump(); loadOlderIfNear();
    });
    q('#chat-jump').addEventListener('click', () => { if (!V) return; V.stick = true; scrollToBottom(true); updateJump(); });
    q('#goal-clear').addEventListener('click', () => {
      if (!V) return;
      const entry = { uuid: crypto.randomUUID(), text: '/goal clear', attachments: [], status: 'queued', at: Date.now() };
      V.outbox.set(entry.uuid, entry); persistOutbox(V); renderOutbox(V); flushOutbox(V);
    });
    q('#chat-history-button').addEventListener('click', openHistory);
    q('#history-filter').addEventListener('input', renderHistory);
    q('#chat-unavailable-retry').addEventListener('click', () => checkCapabilities({ recheck: true }));
    q('#chat-fallback-terminal').addEventListener('click', async () => {
      const text = els.input.value.trim();
      try {
        await createSession('claude', text ? titleFrom(text) : 'Claude Code', chat.draftSettings.project || state.directory);
        if (text) { $('#compose-input').value = text; setCompose(true); toast('已打开 Claude 终端，内容已放入多行输入框，确认后发送。'); els.input.value = ''; }
      } catch (error) { toast(error.message); }
    });
    q('#chat-open-terminal').addEventListener('click', handoff);
    q('#chat-rename').addEventListener('click', () => V && window.renameConversation?.(V.session));
    q('#chat-archive').addEventListener('click', () => V && window.archiveConversation?.(V.session, true));
    q('#chat-delete').addEventListener('click', () => V && window.deleteConversation?.(V.session));
    for (const panel of ['#chat-panel', '#empty-state']) {
      const target = q(panel);
      target.addEventListener('dragover', event => { if (chat.available && event.dataTransfer?.types.includes('Files')) { event.preventDefault(); target.classList.add('dragging'); } });
      target.addEventListener('dragleave', event => { if (!target.contains(event.relatedTarget)) target.classList.remove('dragging'); });
      target.addEventListener('drop', event => {
        target.classList.remove('dragging');
        if (!chat.available || !event.dataTransfer?.files?.length) return;
        event.preventDefault(); event.chatHandled = true; addFiles([...event.dataTransfer.files]);
      });
    }
    window.addEventListener('prefs-changed', updateButtons);
    window.addEventListener('beforeunload', () => { if (V) { V.draft = els.input.value; persistDraft(V); } else { NEW.draft = els.input.value; persistDraft(NEW); } });
    autosize(); updateButtons();
  }
  return {
    setup, init, open, close, reset, endLogin, forget, showWelcome, openHistory, addFiles, interrupt,
    get available() { return chat.available; },
    get session() { return V?.session || null; },
    get draftProject() { return chat.draftSettings.project || ''; },
    // Client-side view of a conversation's link: 'connecting' while the visible view is not in sync.
    // 'unavailable' when chat itself is off (the reason is unavailableReason), not a link that is still connecting.
    connectionOf(id) { const conv = convs.get(id); if (!conv || conv !== V || conv.synced) return null; if (!chat.available && chat.unavailableReason) return 'unavailable'; return conv.lost ? 'lost' : 'connecting'; },
    get unavailableReason() { return chat.available ? '' : chat.unavailableReason; },
    retryCapabilities: () => checkCapabilities({ recheck: true }),
    // Live state only for the visible, synced view; other views' cached state may be stale.
    stateOf(id) { return V?.id === id && V.synced ? V.state : null; },
    focus() { els.input?.focus(); },
    // Default permission mode for new conversations comes from Claude Code's settings (设置 → Claude Code).
    // `directory`: the folder those settings were read for; ignored unless the new conversation starts there.
    // A reply for another folder (out of order, or the folder changed meanwhile) is ignored; a failed read
    // shows as such instead of keeping the previous folder's value. Display only: see submit().
    applyDefaults({ permissionMode, directory, failed = false } = {}) {
      if (typeof directory !== 'string' || directory !== (chat.draftSettings.project || '')) return;
      if (!failed && !permissionMode) return;
      chat.draftDefault = { directory, mode: failed ? null : permissionMode, state: failed ? 'error' : 'ok' };
      if (!V) updateChips();
    },
    // “New session → 对话” only prepares the composer; the conversation is created on the first send.
    prepareNew({ project, name } = {}) { setDraftProject(project || ''); chat.draftSettings.name = (name || '').trim().slice(0, 80); updateChips(); },
    prefill(text) { els.input.value = text; autosize(); updateButtons(); scheduleDraftSave(); els.input.focus(); els.input.setSelectionRange(text.length, text.length); },
  };
})();
