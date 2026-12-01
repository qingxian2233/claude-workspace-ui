/* Development preview only. Never copy this file or the injected script to production. */
(() => {
  'use strict';
  const nativeFetch = window.fetch.bind(window);
  const mode = new URLSearchParams(location.search).get('view');
  let account = sessionStorage.getItem('cw-preview-account') || 'owner';
  let authenticated = sessionStorage.getItem('cw-preview-auth') === '1';
  const banks = new Map();
  function bank() {
    if (!banks.has(account)) banks.set(account, {
      sessions: [
        { id: '11111111-1111-4111-8111-111111111111', kind: 'claude', name: '复现实验 · baseline', directory: 'experiments', available: true, running: true },
        { id: '22222222-2222-4222-8222-222222222222', kind: 'shell', name: '项目终端', directory: '', available: true, running: true },
        { id: '33333333-3333-4333-8333-333333333333', kind: 'resume', name: '文献与笔记', directory: 'notes', available: false, running: false },
      ],
      files: new Map([
        ['README.md', { type: 'file', content: '# 示例科研项目\n\n这是一份用于界面美化的演示数据。\n\n- experiments：实验记录\n- notes：阅读笔记\n\n所有编辑仅保存在当前页面内存中，刷新后重置。\n' }],
        ['experiments', { type: 'directory' }],
        ['experiments/baseline.py', { type: 'file', content: '# 仅作文件编辑器预览\nprint("Hello, research!")\n' }],
        ['notes', { type: 'directory' }],
        ['notes/reading.md', { type: 'file', content: '# 阅读笔记\n\n## 研究问题\n记录观察、方法和下一步实验。\n' }],
        ['exports', { type: 'directory' }],
      ]),
    });
    return banks.get(account);
  }
  if (mode === 'login') authenticated = false;
  if (['workspace', 'terminal', 'files', 'chat', 'chat-new'].includes(mode)) authenticated = true;
  // Hooks for preview/mock-chat.js (also preview-only).
  window.__previewBank = () => bank();
  window.__previewAuthed = () => authenticated;
  // Remembered conversation and tabs are stored per account (cw:<account>:…), like the real page.
  if (mode === 'workspace' || mode === 'login') { localStorage.removeItem('cw:owner:active'); localStorage.removeItem('cw:owner:tabs'); }
  if (mode === 'terminal') { localStorage.setItem('cw:owner:active', JSON.stringify('11111111-1111-4111-8111-111111111111')); localStorage.setItem('cw:owner:tabs', JSON.stringify(['11111111-1111-4111-8111-111111111111'])); }
  if (mode === 'files') localStorage.setItem('cw-sidebar-view', 'files');
  function response(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }); }
  function error(message, status = 400) { return response({ error: message }, status); }
  window.fetch = async (input, options = {}) => {
    const request = input instanceof Request ? input : new Request(new URL(input, location.href), options);
    const url = new URL(request.url);
    if (url.origin !== location.origin) throw new Error('本地演示不发起外部请求。');
    if (!url.pathname.startsWith('/api/')) return nativeFetch(input, options);
    const method = request.method.toUpperCase();
    const pathname = url.pathname;
    const text = ['GET', 'HEAD'].includes(method) ? '' : await request.text();
    let data = {};
    if (text && request.headers.get('Content-Type')?.includes('application/json')) {
      try { data = JSON.parse(text); } catch { return error('JSON 格式错误。'); }
    }
    if (pathname === '/api/auth') return response({ authenticated, account: authenticated ? account : undefined });
    if (pathname === '/api/login') {
      if (!['owner', 'member'].includes(data.account) || !data.key?.trim()) return error('演示账号为 owner 或 member，密钥可填写任意非空文字。', 401);
      account = data.account; authenticated = true;
      sessionStorage.setItem('cw-preview-account', account); sessionStorage.setItem('cw-preview-auth', '1');
      return response({ ok: true, account });
    }
    if (pathname === '/api/logout') { authenticated = false; sessionStorage.removeItem('cw-preview-auth'); return response({ ok: true }); }
    if (!authenticated) return error('请先登录演示账号。', 401);
    const state = bank();
    if (pathname === '/api/info') return response({ hostname: 'preview', account, role: account === 'owner' ? 'owner' : 'member', remoteBrowserUrl: '', workspace: '/workspace', network: 'simulated', claudeVersion: 'preview', maxUpload: 52428800, maxEdit: 2097152 });
    if (pathname === '/api/sessions') {
      if (method === 'GET') return response(state.sessions);
      if (method === 'POST') {
        if (data.name === '文件导出（自动）') return error('本地演示不执行容器命令；真实文件导出需连接原后端。', 409);
        const item = { id: crypto.randomUUID(), kind: data.kind || 'claude', name: data.name || '新会话', directory: data.directory || '', available: true, running: true };
        state.sessions.unshift(item); return response(item, 201);
      }
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)(\/transcript)?$/.exec(pathname);
    if (sessionMatch) {
      const item = state.sessions.find(item => item.id === sessionMatch[1]);
      if (!item) return error('会话不存在。', 404);
      if (method === 'PATCH') { item.name = data.name || item.name; return response(item); }
      if (method === 'DELETE') { state.sessions = state.sessions.filter(session => session !== item); return response({ ok: true }); }
      if (sessionMatch[2]) return response({ content: '这是演示终端记录。' });
    }
    // v1.5.0 file actions on the in-memory demo files (same request / response shapes as backend/file-ops.mjs).
    const bad = item => typeof item !== 'string' || !item || item.startsWith('/') || item.split('/').includes('..');
    const inside = (item, prefix) => item === prefix || item.startsWith(prefix + '/');
    const parentOf = item => item.split('/').slice(0, -1).join('/');
    const join = (dir, name) => dir ? dir + '/' + name : name;
    const freeName = (dir, name, isFile, style) => {
      if (!state.files.has(join(dir, name))) return join(dir, name);
      const dot = isFile ? name.lastIndexOf('.') : -1; const ext = dot > 0 ? name.slice(dot) : ''; const base = ext ? name.slice(0, -ext.length) : name;
      for (let i = style === 'copy' ? 1 : 2; ; i++) { const candidate = join(dir, base + (style === 'copy' ? (i === 1 ? ' 副本' : ` 副本 ${i}`) : ` (${i})`) + ext); if (!state.files.has(candidate)) return candidate; }
    };
    const subtree = item => [...state.files].filter(([name]) => inside(name, item));
    const place = (from, to, keep) => { for (const [name, entry] of subtree(from)) { state.files.set(to + name.slice(from.length), keep ? JSON.parse(JSON.stringify(entry)) : entry); if (!keep) state.files.delete(name); } };
    state.trash = state.trash || [];
    if (pathname === '/api/files/archive') return error('演示环境不提供打包下载；真实后端会把选中的文件和文件夹打成一个 zip。', 501);
    const action = /^\/api\/files\/(copy|move|rename|trash)$/.exec(pathname);
    if (action && method === 'POST') {
      await new Promise(resolve => setTimeout(resolve, 150));
      if (action[1] === 'rename') {
        if (bad(data.path) || !state.files.has(data.path)) return error('找不到这个文件。', 404);
        const name = String(data.name || '').trim(); if (!name || /[/\\]/.test(name) || name === '.' || name === '..') return error('名称无效：不能为空，不能包含 / 或 \\，最长 255 字节。');
        const to = join(parentOf(data.path), name); if (to !== data.path && state.files.has(to)) return error(`这里已经有“${name}”。`, 409);
        place(data.path, to, false); return response({ from: data.path, to });
      }
      const paths = [...new Set(data.paths || [])]; const done = []; const failed = []; const conflicts = [];
      if (action[1] === 'trash') {
        for (const item of paths) {
          if (bad(item) || !state.files.has(item)) { failed.push({ path: item, status: 404, error: '找不到。' }); continue; }
          const id = Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 10).padEnd(8, '0');
          state.trash.push({ id, name: item.split('/').pop(), originalPath: item, type: state.files.get(item).type, size: null, deletedAt: new Date().toISOString(), entries: subtree(item) });
          for (const [name] of subtree(item)) state.files.delete(name);
          done.push({ id, path: item });
        }
        return response({ done, failed });
      }
      const to = data.to || '';
      if (to && state.files.get(to)?.type !== 'directory') return error('目标必须是文件夹。');
      for (const item of paths) {
        const entry = state.files.get(item);
        if (bad(item) || !entry) { failed.push({ path: item, status: 404, error: '找不到。' }); continue; }
        if (entry.type === 'directory' && inside(to, item)) { failed.push({ path: item, status: 400, error: '不能放进它自己里面。' }); continue; }
        if (action[1] === 'move' && parentOf(item) === to) continue;
        let target = join(to, item.split('/').pop());
        if (state.files.has(target)) {
          if (action[1] === 'move' && data.conflict !== 'rename') { conflicts.push(item); continue; }
          target = freeName(to, item.split('/').pop(), entry.type !== 'directory', action[1] === 'copy' ? 'copy' : 'move');
        }
        place(item, target, action[1] === 'copy'); done.push({ from: item, to: target });
      }
      return response(action[1] === 'move' ? { done, failed, conflicts } : { done, failed });
    }
    if (pathname === '/api/trash' && method === 'GET') return response({ items: state.trash.map(({ entries, ...item }) => item).reverse() });
    if (pathname === '/api/trash/restore' && method === 'POST') {
      const done = []; const failed = [];
      for (const id of data.ids || []) {
        const index = state.trash.findIndex(item => item.id === id); if (index < 0) { failed.push({ id, status: 404, error: '回收站里没有这个项目。' }); continue; }
        const item = state.trash.splice(index, 1)[0];
        let dir = ''; for (const part of parentOf(item.originalPath).split('/').filter(Boolean)) { dir = join(dir, part); if (!state.files.has(dir)) state.files.set(dir, { type: 'directory' }); }
        const target = freeName(parentOf(item.originalPath), item.name, item.type !== 'directory', 'move');
        for (const [name, entry] of item.entries) state.files.set(target + name.slice(item.originalPath.length), entry);
        done.push({ id, path: target, renamed: target !== item.originalPath });
      }
      return response({ done, failed });
    }
    if (pathname === '/api/trash/purge' && method === 'POST') {
      const ids = data.all ? state.trash.map(item => item.id) : data.ids || [];
      state.trash = state.trash.filter(item => !ids.includes(item.id));
      return response({ done: ids.map(id => ({ id })), failed: [] });
    }
    const relative = url.searchParams.get('path') || '';
    if (relative.startsWith('/') || relative.split('/').includes('..')) return error('演示文件路径必须位于工作区内。', 403);
    if (pathname === '/api/files') {
      const prefix = relative ? relative + '/' : '';
      const entries = [...state.files].filter(([name]) => name.startsWith(prefix) && name !== relative && !name.slice(prefix.length).includes('/'))
        .map(([name, item]) => ({ name: name.slice(prefix.length), type: item.type }))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
      return response({ path: relative, entries, truncated: false });
    }
    if (pathname === '/api/folders' && method === 'POST') {
      if (!data.path || data.path.startsWith('/') || data.path.split('/').includes('..')) return error('目录名称无效。');
      if (state.files.has(data.path)) return error('文件已存在。', 409);
      state.files.set(data.path, { type: 'directory' }); return response({ ok: true }, 201);
    }
    if (pathname === '/api/file') {
      const file = state.files.get(relative);
      if (method === 'GET') {
        if (!file || file.type !== 'file') return error('文件不存在。', 404);
        return response({ path: relative, content: file.content, size: new TextEncoder().encode(file.content).length });
      }
      if (method === 'PUT') {
        if (!relative) return error('文件名称不能为空。');
        if (file && url.searchParams.get('overwrite') !== '1') return error('文件已存在。', 409);
        state.files.set(relative, { type: 'file', content: text }); return response({ ok: true });
      }
      if (method === 'DELETE') { state.files.delete(relative); return response({ ok: true }); }
    }
    return error('此操作需要真实后端；当前仅供界面预览。', 501);
  };
  class PreviewWebSocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) {
      super(); this.url = String(url); this.readyState = 0; this.line = '';
      const target = new URL(url, location.href);
      if (target.host !== location.host || target.pathname !== '/ws') throw new Error('演示终端只接受本地 /ws。');
      this.session = bank().sessions.find(item => item.id === target.searchParams.get('session'));
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1; this.dispatchEvent(new Event('open'));
        this.emit({ type: 'ready' });
        this.output('\x1b[38;2;216;138;109mClaude Workspace · 界面演示\x1b[0m\r\n\r\n');
        this.output('这是模拟终端，可体验输入、快捷键和多行编辑。\r\n不会运行命令，也不会调用 Claude 或连接服务器。\r\n\r\n');
        this.output((this.session?.kind === 'shell' ? 'preview@workspace $ ' : '❯ '));
      }, 80);
    }
    emit(data) { if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    output(data) { this.emit({ type: 'output', data }); }
    send(raw) {
      if (this.readyState !== 1) return;
      const msg = JSON.parse(raw);
      if (msg.type !== 'input') return;
      if (msg.data.startsWith('\x1b[') && !msg.data.startsWith('\x1b[200~')) return;
      const value = msg.data.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '');
      for (const char of value) {
        if (char === '\x03') { this.line = ''; this.output('^C\r\n❯ '); }
        else if (char === '\r' || char === '\n') {
          const hasText = this.line.trim(); this.line = ''; this.output('\r\n');
          if (hasText) this.output('\x1b[38;2;143;146;159m演示已收到输入；真实执行交由原后端。\x1b[0m\r\n\r\n');
          this.output(this.session?.kind === 'shell' ? 'preview@workspace $ ' : '❯ ');
        } else if (char === '\x7f' || char === '\b') { if (this.line) { this.line = this.line.slice(0, -1); this.output('\b \b'); } }
        else if (char >= ' ') { this.line += char; this.output(char); }
      }
    }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean: true }));
    }
  }
  window.WebSocket = PreviewWebSocket;
  document.addEventListener('DOMContentLoaded', () => {
    const badge = document.createElement('div'); badge.id = 'frontend-preview-note';
    Object.assign(badge.style, { position: 'fixed', right: '12px', bottom: '30px', zIndex: '9999', background: '#221d19', color: '#edaf95', border: '1px solid #5d4438', borderRadius: '7px', padding: '7px 11px', font: '11px system-ui', boxShadow: '0 2px 12px #0004' });
    badge.textContent = '本地界面演示 · 数据刷新后重置';
    badge.title = '此提示只由 preview/mock.js 注入，不属于正式界面。'; document.body.append(badge);
  });
})();
