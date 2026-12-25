'use strict';
/* NAS sync: the “NAS 同步” settings page and the sync window with its two directions: exchange → NAS, NAS → inbox.
   /api/nas/* is answered by the separate nas-sync service (through the gateway, not through the workspace);
   /api/exchange/marks comes from the workspace and only says which finished conversations left new files.
   The password exists in this page only between typing and pressing 保存. Nothing here is kept in browser storage.
   app.js / chat.js globals (api, toast, element, uiConfirm, state, currentAccount, ChatUI) are used at call time. */
const NasUI = (() => {
  const q = selector => document.querySelector(selector);
  const h = (tag, className, text) => element(tag, className, text);
  const blank = () => ({ status: null, unavailable: '', marks: [], files: [], rejected: [], truncated: false, selected: new Set(), listed: false, attempt: null, removeAfter: null, held: { items: [], bytes: 0 }, sending: false, filesSeq: 0 });
  const blankIn = () => ({ files: [], rejected: [], truncated: false, copies: { items: [], bytes: 0 }, selected: new Set(), listed: false, attempt: null, sending: false, seq: 0 });
  const ui = { ...blank(), epoch: 0 };
  const inbox = { ...blankIn(), timer: 0 };   // the way back
  const ACTIVE = ['queued', 'preparing', 'uploading'];
  const STATE_LABELS = { queued: '等待开始', preparing: '正在核对文件并生成清单', uploading: '正在同步', completed: '全部同步完成', partial: '部分文件没有同步', failed: '没有同步成功', interrupted: '同步被中断，可以重试' };
  // As in SettingsUI / FilesUI: a reply for an earlier login changes nothing.
  const token = () => ({ epoch: ui.epoch, account: currentAccount });
  const live = held => held.epoch === ui.epoch && held.account === currentAccount && state.authenticated === true;
  const size = bytes => { let value = bytes; for (const unit of ['B', 'KB', 'MB']) { if (value < 1024) return (unit === 'B' ? value : value.toFixed(1)) + ' ' + unit; value /= 1024; } return value.toFixed(2) + ' GB'; };
  const button = (className, label, run) => { const node = h('button', className, label); node.type = 'button'; node.addEventListener('click', run); return node; };

  /* ───────── task progress, the same for both directions ───────── */
  function tracker({ url, box, changed, finished }) {
    let task = null; let timer = 0;
    const active = () => ACTIVE.includes(task?.state);
    function show(next, started = false) {
      const wasActive = started || active(); task = next; clearTimeout(timer);
      render(); changed();
      if (active()) timer = setTimeout(() => poll(next.id), 1000);
      else if (wasActive) finished(next);
    }
    async function poll(id) {
      const held = token();
      try { const next = await api(url + '/' + id); if (live(held) && task?.id === id) show(next); }
      catch (error) { if (!live(held)) return; if (error.status === 404) { task = null; render(); return; } timer = setTimeout(() => poll(id), 4000); }
    }
    // Opening the window shows the newest task if it is running or needs attention (also after a page reload).
    async function resume() {
      if (task) return;
      const held = token();
      try {
        const { tasks } = await api(url); if (!live(held) || task || !tasks[0] || tasks[0].state === 'completed') return;
        const newest = await api(url + '/' + tasks[0].id); if (live(held) && !task) show(newest);
      } catch { /* the file list reports connection problems */ }
    }
    async function retry(id, control) {
      const held = token(); control.disabled = true;
      try { const next = await api(`${url}/${id}/retry`, { method: 'POST', json: {} }); if (live(held)) show(next, true); }
      catch (error) { if (live(held)) { control.disabled = false; toast('没有重试：' + error.message); } }
    }
    function render() {
      const node = q(box); node.classList.toggle('hidden', !task); node.replaceChildren(); if (!task) return;
      const { files, bytes, sentBytes, synced, failed, conflicts } = task.totals;
      const top = h('div', 'nas-task-top'); top.append(h('strong', '', STATE_LABELS[task.state] || task.state));
      if (!active() && task.state !== 'completed') top.append(button('secondary small', '重试', event => retry(task.id, event.currentTarget)));
      const bar = h('progress'); bar.max = Math.max(1, bytes); bar.value = task.state === 'completed' ? bar.max : sentBytes; bar.setAttribute('aria-label', '同步进度');
      node.append(top, bar, h('small', '', `共 ${files} 个文件 · 成功 ${synced} · 失败 ${failed} · 冲突 ${conflicts} · ${size(sentBytes)} / ${size(bytes)}`));
      const problems = task.files.filter(file => file.error);
      if (problems.length) { const list = h('ul', 'nas-errors'); for (const file of problems) { const item = h('li'); item.append(h('strong', '', file.path), document.createTextNode('：' + file.error)); list.append(item); } node.append(list); }
    }
    return { show, resume, render, active, reset() { task = null; clearTimeout(timer); render(); } };
  }
  const outTask = tracker({ url: '/api/nas/tasks', box: '#nas-task', changed: () => renderSelection(), finished: task => finished(task) });
  const inTask = tracker({ url: '/api/nas/inbox/tasks', box: '#nas-in-task', changed: () => renderInSelection(), finished: async () => { await loadInbox(); if (state.sidebarView === 'files') refreshFiles().catch(() => {}); } });

  /* ───────── status and marks ───────── */
  async function loadStatus() {
    const held = token();
    try { const status = await api('/api/nas/status'); if (!live(held)) return; ui.status = status; ui.unavailable = ''; }
    catch (error) { if (!live(held)) return; ui.status = null; ui.unavailable = error.status === 404 || error.status === 503 ? '这台服务器还没有启用 NAS 同步服务。管理员可以在服务器上运行 ./deploy.sh nas-init /目标文件夹 来启用。' : error.message; }
    q('#open-nas-sync').classList.toggle('hidden', !ui.status);
    q('#nas-tabs').classList.toggle('hidden', !ui.status?.inbox); if (!ui.status?.inbox) selectTab('out');
    renderBadge();
  }
  async function refreshMarks() {
    const held = token(); if (!state.authenticated) return;
    try { const data = await api('/api/exchange/marks'); if (!live(held)) return; ui.marks = data.marks; } catch { return; }
    renderBadge();
    if (q('#nas-dialog').open) await loadFiles();
  }
  // Marked files that are still there and not synced yet; before the first listing every mark counts.
  function pendingIn(mark) { return ui.listed ? mark.files.filter(path => ui.files.some(file => file.path === path && !file.synced)) : mark.files; }
  function renderBadge() {
    const waiting = Boolean(ui.status) && ui.marks.some(mark => pendingIn(mark).length);
    q('#nas-badge').classList.toggle('hidden', !waiting);
    const label = waiting ? 'NAS 同步（有待同步文件）' : 'NAS 同步'; q('#open-nas-sync').title = label; q('#open-nas-sync').setAttribute('aria-label', label);
  }

  // Folder mode needs no account; WebDAV mode does. '' when ready.
  function notReady() {
    if (!ui.status) return ui.unavailable;
    if (ui.status.problem) return ui.status.problem;
    if (state.sessions.some(session => session.status?.activity && session.status.activity !== 'idle')) return '还有对话在运行，等它完成或停止后再同步';
    return ui.status.credentials && !ui.status.credentials.configured ? '还没有配置 NAS 账号（设置 → NAS 同步）' : '';
  }

  /* ───────── sync window ───────── */
  async function open() {
    const held = token();
    if (!ui.status || ui.status.problem) { await loadStatus(); if (!live(held)) return; }
    if (!ui.status) return toast(ui.unavailable);
    if (!q('#nas-dialog').open) q('#nas-dialog').showModal();
    outTask.render(); renderFiles();
    await Promise.all([loadFiles(), loadHeld(), outTask.resume(), ...(ui.status.inbox && !q('#nas-in').classList.contains('hidden') ? [openInbox()] : [])]);
  }
  function selectTab(name) {
    for (const tab of document.querySelectorAll('[data-nas-tab]')) tab.setAttribute('aria-selected', String(tab.dataset.nasTab === name));
    q('#nas-out').classList.toggle('hidden', name !== 'out'); q('#nas-in').classList.toggle('hidden', name !== 'in');
  }
  async function loadFiles() {
    const held = token(); const seq = ++ui.filesSeq; const first = !ui.listed;
    let data;
    try { data = await api('/api/nas/files'); }
    catch (error) { if (live(held) && seq === ui.filesSeq) q('#nas-files').replaceChildren(h('div', 'settings-error', error.message)); return; }
    if (!live(held) || seq !== ui.filesSeq) return;
    // A selected file that changed meanwhile is no longer the file the user chose.
    const before = new Map(ui.files.map(file => [file.path, file.version]));
    Object.assign(ui, { files: data.files, rejected: data.rejected, truncated: data.truncated, listed: true });
    if (first) ui.selected = new Set(ui.marks.flatMap(pendingIn));
    else ui.selected = new Set(data.files.filter(file => ui.selected.has(file.path) && before.get(file.path) === file.version).map(file => file.path));
    renderFiles(); renderBadge();
  }
  function renderFiles() {
    const marks = q('#nas-marks'); marks.replaceChildren();
    for (const mark of ui.marks) {
      const paths = pendingIn(mark); if (!paths.length || !ui.listed) continue;
      const row = h('div', 'nas-mark');
      row.append(h('span', '', `「${mark.name}」${mark.outcome === 'stopped' ? '已停止' : '已完成'}，有 ${paths.length}${mark.truncated ? '+' : ''} 个待同步文件`),
        button('text-button', '只选这些', () => { ui.selected = new Set(paths); renderFiles(); }),
        button('text-button', '忽略', () => api('/api/exchange/marks/dismiss', { method: 'POST', json: { sessionId: mark.sessionId } }).catch(error => toast(error.message))));
      marks.append(row);
    }
    const list = q('#nas-files'); const top = list.scrollTop; list.replaceChildren();
    if (!ui.listed) list.append(h('p', 'settings-loading', '正在读取交换目录…'));
    else if (!ui.files.length && !ui.rejected.length) list.append(h('p', 'menu-empty', '交换目录是空的。把要同步的文件放进 /workspace/exchange，或让 Claude 把成果保存到那里。'));
    for (const file of ui.files) {
      const row = h('label', 'nas-file'); const box = h('input'); box.type = 'checkbox'; box.checked = ui.selected.has(file.path); box.dataset.path = file.path;
      box.addEventListener('change', () => { if (box.checked) ui.selected.add(file.path); else ui.selected.delete(file.path); renderSelection(); });
      row.append(box, h('span', 'nas-file-name', file.path), h('small', '', size(file.size) + (file.synced ? ' · 已同步' : file.update ? ' · 有修改，将更新（旧版移到 .history）' : ''))); list.append(row);
    }
    for (const file of ui.rejected) { const row = h('div', 'nas-file rejected'); row.append(h('span', 'nas-file-name', file.path), h('small', '', file.reason)); list.append(row); }
    if (ui.truncated) list.append(h('p', 'menu-empty', '文件太多，只显示了一部分。'));
    list.scrollTop = top; q('#nas-clean').classList.toggle('hidden', !ui.files.some(file => file.synced)); renderSelection();
  }
  const chosen = () => ui.files.filter(file => ui.selected.has(file.path));
  function renderSelection() {
    const files = chosen(); const all = q('#nas-all'); const busy = ui.sending || outTask.active();
    all.checked = files.length > 0 && files.length === ui.files.length; all.indeterminate = files.length > 0 && files.length < ui.files.length; all.disabled = !ui.files.length;
    const problem = notReady();
    q('#nas-selected').textContent = problem ? problem : files.length ? `已选 ${files.length} 个文件，共 ${size(files.reduce((sum, file) => sum + file.size, 0))}` : '没有选择文件';
    q('#nas-confirm').disabled = Boolean(problem) || !files.length || busy;
  }
  async function confirm() {
    const files = chosen().map(({ path, version, update }) => ({ path, version, ...(update ? { update: true } : {}) })); if (!files.length || ui.sending) return;
    const paths = new Set(files.map(file => file.path));
    const source = ui.marks.find(mark => mark.files.some(path => paths.has(path)));
    const sessionId = source?.sessionId || ChatUI.session?.id || null;
    // Same selection again (for example after a lost reply) → same task ID → the service creates one task only.
    const key = JSON.stringify([sessionId, files]);
    if (ui.attempt?.key !== key) ui.attempt = { key, id: crypto.randomUUID() };
    const held = token(); ui.sending = true; renderSelection();
    try {
      const task = await api('/api/nas/tasks', { method: 'POST', json: { id: ui.attempt.id, sessionId, confirmed: true, files } });
      if (!live(held)) return;
      ui.attempt = null; ui.selected.clear(); ui.removeAfter = q('#nas-remove').checked ? task.id : null; outTask.show(task, true);
    } catch (error) { if (live(held)) { toast('没有开始同步：' + error.message); if (error.status === 409) loadFiles(); } }
    finally { if (live(held)) { ui.sending = false; renderFiles(); } }
  }

  async function finished(task) {
    if (ui.removeAfter === task.id) await clean(task.files.filter(file => file.state === 'synced'));
    await loadFiles();
  }
  // Empties the outbox. The workspace takes a file out only if its content still is what was synced, and holds it.
  async function clean(files) {
    if (!files.length) return;
    const held = token();
    try {
      const { removed, kept } = await api('/api/exchange/clean', { method: 'POST', json: { files: files.map(({ path, version, sha256 }) => ({ path, version, sha256 })) } });
      if (live(held)) toast(`已从 exchange 移走 ${removed.length} 个已同步的文件` + (kept.length ? `；${kept.length} 个和同步的版本不一致，保留在原处。` : '。'));
    } catch (error) { if (live(held)) toast('文件已同步，但没有从 exchange 移走：' + error.message); }
    if (live(held)) await loadHeld();
  }

  /* ───────── files taken out ───────── */
  async function loadHeld() {
    const held = token();
    try { const data = await api('/api/exchange/held'); if (live(held)) ui.held = data; } catch { return; }
    if (live(held)) renderHeld();
  }
  function renderHeld() {
    const box = q('#nas-held'); const { items, bytes } = ui.held; const changed = items.filter(item => item.changed).length;
    box.classList.toggle('hidden', !items.length); box.classList.toggle('attention', changed > 0);
    box.querySelector('summary').textContent = `已移走的文件：${items.length} 个，占用 ${size(bytes)}` + (changed ? ` · ${changed} 个有没同步过的内容，建议恢复查看` : '');
    box.querySelector('.nas-held-list').replaceChildren(...items.map(item => {
      const row = h('div', 'nas-file');
      row.append(h('span', 'nas-file-name', item.path), h('small', '', size(item.size) + (item.changed ? ' · 有没同步过的内容' : '')), button('text-button', '恢复', () => restore(item)));
      return row;
    }));
  }
  async function restore(item) {
    const held = token();
    try { const { restored, failed } = await api('/api/exchange/held/restore', { method: 'POST', json: { ids: [item.id] } }); if (live(held)) toast(failed.length ? failed[0].reason : restored[0].path === item.path ? '已恢复到 exchange。' : `原来的名字已有新文件，已恢复为 ${restored[0].path}。`); }
    catch (error) { if (live(held)) toast('没有恢复：' + error.message); }
    if (live(held)) await Promise.all([loadHeld(), loadFiles()]);
  }

  /* ───────── from the NAS to the inbox ───────── */
  const openInbox = () => { renderInbox(); return Promise.all([loadInbox(), inTask.resume()]); };
  async function loadInbox() {
    const held = token(); const seq = ++inbox.seq; clearTimeout(inbox.timer);
    let data;
    try { data = await api('/api/nas/inbox/files'); }
    catch (error) { if (live(held) && seq === inbox.seq) { Object.assign(inbox, { files: [], rejected: [], listed: false }); inbox.selected.clear(); renderInbox(); q('#nas-in-files').replaceChildren(h('div', 'settings-error', error.message)); } return; }
    if (!live(held) || seq !== inbox.seq) return;
    const before = new Map(inbox.files.map(file => [file.path, file.version]));
    // What the user put there comes first; what this account synced to the NAS itself comes last.
    const files = data.files.toSorted((a, b) => Number(a.fromSync) - Number(b.fromSync));
    Object.assign(inbox, { files, rejected: data.rejected, truncated: data.truncated, copies: data.inbox, listed: true });
    inbox.selected = new Set(files.filter(file => inbox.selected.has(file.path) && before.get(file.path) === file.version).map(file => file.path));
    renderInbox();
    // An upload that has just ended becomes selectable by itself.
    if (data.rejected.some(file => file.settling)) inbox.timer = setTimeout(() => { if (live(held) && q('#nas-dialog').open) loadInbox(); }, 5000);
  }
  const fresh = file => !file.synced && !file.fromSync;
  const visibleIn = () => { const text = q('#nas-in-filter').value.trim().toLowerCase(); return inbox.files.filter(file => file.path.toLowerCase().includes(text)); };
  function renderInbox() {
    const list = q('#nas-in-files'); const top = list.scrollTop; list.replaceChildren(); const files = visibleIn();
    q('#nas-in-filter').classList.toggle('hidden', inbox.files.length < 12 && !q('#nas-in-filter').value);
    if (!inbox.listed) list.append(h('p', 'settings-loading', '正在读取 NAS 文件夹…'));
    else if (!inbox.files.length && !inbox.rejected.length) list.append(h('p', 'menu-empty', '你的 NAS 文件夹是空的。先用 AList 把资料传进去，再点“刷新”。'));
    else if (!files.length && inbox.files.length) list.append(h('p', 'menu-empty', '没有匹配的文件。'));
    for (const file of files) {
      const row = h('label', 'nas-file'); const box = h('input'); box.type = 'checkbox'; box.checked = inbox.selected.has(file.path); box.dataset.path = file.path;
      box.addEventListener('change', () => { if (box.checked) inbox.selected.add(file.path); else inbox.selected.delete(file.path); renderInSelection(); });
      row.append(box, h('span', 'nas-file-name', file.path), h('small', '', size(file.size) + (file.synced ? ' · 已取' : file.update ? ' · NAS 上有新版，将更新' : '') + (file.fromSync ? ' · 从工作区同步来的' : ''))); list.append(row);
    }
    for (const file of inbox.rejected) { const row = h('div', 'nas-file rejected'); row.append(h('span', 'nas-file-name', file.path), h('small', '', file.reason)); list.append(row); }
    if (inbox.truncated) list.append(h('p', 'menu-empty', '文件太多，只显示了一部分。'));
    list.scrollTop = top; renderCopies(); renderInSelection();
  }
  function renderInSelection() {
    const files = inbox.files.filter(file => inbox.selected.has(file.path)); const candidates = visibleIn().filter(fresh); const picked = candidates.filter(file => inbox.selected.has(file.path)).length;
    const all = q('#nas-in-all'); all.disabled = !candidates.length; all.checked = picked > 0 && picked === candidates.length; all.indeterminate = picked > 0 && picked < candidates.length;
    const problem = ui.status?.problem || ui.status?.inbox?.problem || '';
    q('#nas-in-selected').textContent = problem || (files.length ? `已选 ${files.length} 个文件，共 ${size(files.reduce((sum, file) => sum + file.size, 0))}` : '没有选择文件');
    q('#nas-in-confirm').disabled = Boolean(problem) || !files.length || inbox.sending || inTask.active();
    for (const control of q('#nas-in-copies').querySelectorAll('button')) control.disabled = inTask.active();
  }
  async function fetchSelected() {
    const files = inbox.files.filter(file => inbox.selected.has(file.path)).map(({ path, version, update }) => ({ path, version, ...(update ? { update: true } : {}) })); if (!files.length || inbox.sending) return;
    const key = JSON.stringify(files); if (inbox.attempt?.key !== key) inbox.attempt = { key, id: crypto.randomUUID() };
    const held = token(); inbox.sending = true; renderInSelection();
    try {
      const task = await api('/api/nas/inbox/tasks', { method: 'POST', json: { id: inbox.attempt.id, sessionId: null, confirmed: true, files } });
      if (!live(held)) return;
      inbox.attempt = null; inbox.selected.clear(); inTask.show(task, true);
    } catch (error) { if (live(held)) { toast('没有开始：' + error.message); if (error.status === 409) loadInbox(); } }
    finally { if (live(held)) { inbox.sending = false; renderInbox(); } }
  }
  function renderCopies() {
    const box = q('#nas-in-copies'); const { items, bytes } = inbox.copies; box.classList.toggle('hidden', !inbox.listed || !items.length);
    box.querySelector('summary').textContent = `工作区里的资料：${items.length}${inbox.copies.truncated ? '+' : ''} 个，占用 ${size(bytes)}`;
    box.querySelector('.nas-held-list').replaceChildren(...items.map(item => { const row = h('div', 'nas-file'); row.append(h('span', 'nas-file-name', item.path), h('small', '', size(item.size)), button('text-button', '移除', () => removeCopies([item]))); return row; }));
  }
  async function removeCopies(items) {
    const held = token(); const same = new Set(inbox.files.filter(file => file.synced).map(file => file.path)); const last = items.filter(item => !same.has(item.path)).length;
    const what = items.length === 1 ? `“${items[0].path}”` : ` ${items.length} 个文件`;
    if (!await uiConfirm(`从工作区移除${what}？` + (last ? `${items.length === 1 ? '' : `其中 ${last} 个`}在 NAS 上已经没有相同的原件，移除后找不回来。` : 'NAS 上的原件不受影响，以后可以再取。')) || !live(held)) return;
    try { const { removed, failed } = await api('/api/nas/inbox/remove', { method: 'POST', json: { files: items.map(({ path, version }) => ({ path, version })) } }); if (live(held)) toast(failed.length ? `移除了 ${removed.length} 个，${failed.length} 个没有移除：${failed[0].reason}` : `已从工作区移除 ${removed.length} 个文件。`); }
    catch (error) { if (live(held)) toast('没有移除：' + error.message); }
    if (live(held)) { await loadInbox(); if (state.sidebarView === 'files') refreshFiles().catch(() => {}); }
  }

  /* ───────── settings page ───────── */
  async function renderSettings(root, { heading, row }) {
    const held = token(); const title = () => heading('NAS 同步', '把 /workspace/exchange 里你选中的文件同步到 NAS，或把 NAS 里你选中的资料取到 /workspace/inbox。Claude 所在的容器碰不到 NAS 上的文件。');
    root.replaceChildren(title(), h('p', 'settings-loading', '正在读取…'));
    await loadStatus(); if (!live(held)) return;
    root.replaceChildren(title());
    if (!ui.status) { root.append(h('div', 'settings-error', ui.unavailable)); return; }
    const { target, credentials, problem } = ui.status;
    if (!credentials) {   // folder mode: nothing to fill in
      root.append(row('同步文件夹', '你的网页账号对应的固定文件夹，由服务器管理员设置，网页不能修改。', h('span', 'nas-target', target.directory)));
      if (problem) root.append(h('div', 'settings-error', problem)); else root.append(row('可用空间', '目标硬盘还能写入的大小。', h('span', 'nas-target', size(ui.status.freeBytes))));
      if (ui.status.inbox) root.append(row('取资料', '从 NAS 取来的资料放在这里，Claude 只能读。', h('span', 'nas-target', ui.status.inbox.directory)));
      if (ui.status.inbox?.problem) root.append(h('div', 'settings-error', ui.status.inbox.problem));
      return;
    }
    root.append(row('NAS 地址', '由服务器管理员固定，网页不能修改。', h('span', 'nas-target', target.origin)), row('同步目录', '你的网页账号对应的固定目录。', h('span', 'nas-target', target.directory)));
    if (credentials.problem) root.append(h('div', 'settings-error', credentials.problem));
    const form = h('form'); form.autocomplete = 'off';
    const username = h('input'); username.autocomplete = 'off'; username.required = true; username.maxLength = 128; username.spellcheck = false; username.setAttribute('aria-label', 'NAS 用户名');
    const password = h('input'); password.type = 'password'; password.autocomplete = 'new-password'; password.required = true; password.maxLength = 1024; password.setAttribute('aria-label', 'NAS 密码');
    username.placeholder = password.placeholder = credentials.configured ? '已保存，重新填写可替换' : '';
    const result = h('p', 'nas-result settings-status'); result.setAttribute('role', 'status');
    const show = (text, kind) => { result.className = 'nas-result settings-status ' + kind; result.textContent = text; };
    const save = h('button', 'primary small', '保存'); save.type = 'submit';
    const test = button('secondary small', '测试连接', async () => {
      test.disabled = true; show('正在连接 NAS…', '');
      try { const reply = await api('/api/nas/test', { method: 'POST', json: {} }); if (live(held)) show(reply.directoryExists ? '连接成功，同步目录可以访问。' : '连接成功。同步目录还不存在，首次同步时会创建。', 'ok'); }
      catch (error) { if (live(held)) show(error.message, 'error'); }
      finally { test.disabled = !ui.status?.credentials.configured; }
    });
    const remove = button('secondary small danger-text', '清除凭据', async () => {
      if (!await uiConfirm('清除保存的 NAS 账号和密码？之后需要重新填写才能同步。') || !live(held)) return;
      try { await api('/api/nas/credentials', { method: 'DELETE' }); if (live(held)) { toast('已清除 NAS 凭据。'); renderSettings(root, { heading, row }); } } catch (error) { if (live(held)) show(error.message, 'error'); }
    });
    test.disabled = !credentials.configured; remove.disabled = !credentials.configured && !credentials.problem;
    form.addEventListener('submit', async event => {
      event.preventDefault(); save.disabled = true;
      const entered = { username: username.value.trim(), password: password.value }; password.value = '';
      try { await api('/api/nas/credentials', { method: 'PUT', json: entered }); if (live(held)) { await renderSettings(root, { heading, row }); if (live(held)) toast('已加密保存。可以点“测试连接”。'); } }
      catch (error) { if (live(held)) show('没有保存：' + error.message, 'error'); }
      finally { entered.password = ''; save.disabled = false; }
    });
    const actions = h('div', 'nas-form-actions'); actions.append(save, test, remove);
    form.append(row('NAS 用户名', '请用 AList 里只能访问同步目录的低权限账号，不要用管理员账号。', username), row('NAS 密码', '加密保存在同步服务里，保存后不再显示。', password), actions, result);
    root.append(form);
  }

  function conversationChanged() { if (q('#nas-dialog').open) renderSelection(); }
  function start() { loadStatus(); refreshMarks(); }
  function reset() {
    ui.epoch++; clearTimeout(inbox.timer); Object.assign(ui, blank()); Object.assign(inbox, blankIn()); outTask.reset(); inTask.reset();
    q('#open-nas-sync').classList.add('hidden'); q('#nas-badge').classList.add('hidden');
    selectTab('out'); q('#nas-tabs').classList.add('hidden'); q('#nas-in-filter').value = '';
    for (const id of ['#nas-files', '#nas-marks', '#nas-held .nas-held-list', '#nas-in-files', '#nas-in-copies .nas-held-list']) q(id).replaceChildren();
    q('#nas-held').classList.add('hidden'); q('#nas-in-copies').classList.add('hidden');
    if (q('#nas-dialog').open) q('#nas-dialog').close();
  }
  function setup() {
    q('#open-nas-sync').addEventListener('click', open);
    q('#nas-refresh').addEventListener('click', () => { loadFiles(); loadHeld(); });
    q('#nas-confirm').addEventListener('click', confirm);
    for (const tab of document.querySelectorAll('[data-nas-tab]')) tab.addEventListener('click', () => { selectTab(tab.dataset.nasTab); if (tab.dataset.nasTab === 'in') openInbox(); });
    q('#nas-in-refresh').addEventListener('click', () => { loadStatus(); loadInbox(); });
    q('#nas-in-confirm').addEventListener('click', fetchSelected);
    q('#nas-in-filter').addEventListener('input', renderInbox);
    q('#nas-in-clear').addEventListener('click', () => removeCopies(inbox.copies.items));
    q('#nas-in-all').addEventListener('change', event => { for (const file of visibleIn().filter(fresh)) { if (event.target.checked) inbox.selected.add(file.path); else inbox.selected.delete(file.path); } renderInbox(); });
    q('#nas-clean').addEventListener('click', async () => { await clean(ui.files.filter(file => file.synced)); await loadFiles(); });
    q('#nas-all').addEventListener('change', event => { ui.selected = new Set(event.target.checked ? ui.files.map(file => file.path) : []); renderFiles(); });
  }
  return { setup, start, reset, open, refreshMarks, conversationChanged, renderSettings };
})();
