'use strict';
/* Files sidebar actions (v1.5.0): selection (Ctrl/⌘ and Shift click, Ctrl A), right-click / long-press / ⋯ menu,
   copy · cut · paste inside the workspace, rename, download (folders and several items as one zip),
   copy path, and delete to a recoverable 回收站 (trash window: restore, delete for good, empty).
   app.js globals (api, toast, element, icon, state, refreshFiles, relativeJoin, openFile, download, uiConfirm,
   uiPrompt, editorDirty, closeEditor, isMobile, closeItemMenu, uploadFiles) are used at call time. */
const FilesUI = (() => {
  const q = selector => document.querySelector(selector);
  const ui = { selected: new Set(), anchor: null, dir: null, selecting: false, clipboard: null, undo: null, undoTimer: 0, busy: false, epoch: 0 };
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || '');
  const mod = isMac ? '⌘' : 'Ctrl+';
  const where = relative => '/workspace' + (relative ? '/' + relative : '');
  const parentOf = relative => relative.split('/').slice(0, -1).join('/');
  const baseName = relative => relative.split('/').pop();
  const entryOf = relative => state.files.find(file => relativeJoin(state.directory, file.name) === relative);
  // Work started for one login never touches the next one (same idea as SettingsUI).
  const token = () => ({ epoch: ui.epoch, account: currentAccount, authEpoch: state.authEpoch });
  const live = held => held.epoch === ui.epoch && held.account === currentAccount && held.authEpoch === state.authEpoch && state.authenticated;

  /* ───────── selection ───────── */
  function visiblePaths() { return [...q('#file-list').querySelectorAll('.file-row')].map(row => row.dataset.path); }
  // Called by renderFiles(): selection belongs to one folder and only to entries that still exist.
  function prune() {
    if (ui.dir !== state.directory) { ui.selected.clear(); ui.anchor = null; ui.dir = state.directory; ui.selecting = false; }
    const names = new Set(state.files.map(file => relativeJoin(state.directory, file.name)));
    for (const relative of [...ui.selected]) if (!names.has(relative)) ui.selected.delete(relative);
  }
  function setSelection(paths, anchor = paths.at(-1) ?? null) { ui.selected = new Set(paths); ui.anchor = anchor; paint(); }
  function paint() {
    for (const row of document.querySelectorAll('#file-list .file-row')) {
      const on = ui.selected.has(row.dataset.path);
      row.classList.toggle('selected', on); row.querySelector('.file-item')?.setAttribute('aria-pressed', String(on));
      row.classList.toggle('cut', ui.clipboard?.mode === 'cut' && ui.clipboard.paths.includes(row.dataset.path));
    }
    q('#file-list')?.classList.toggle('selecting', ui.selecting);
    renderBar();
  }
  // Click on a row: true when handled here (modifier click or selection mode), else app.js opens the item.
  function click(event, relative) {
    if (event.shiftKey && ui.anchor && visiblePaths().includes(ui.anchor)) {
      const order = visiblePaths(); const [a, b] = [order.indexOf(ui.anchor), order.indexOf(relative)].sort((x, y) => x - y);
      ui.selected = new Set(order.slice(a, b + 1)); paint(); return true;
    }
    if (event.ctrlKey || event.metaKey || ui.selecting) {
      if (ui.selected.has(relative)) ui.selected.delete(relative); else ui.selected.add(relative);
      ui.anchor = relative; paint(); return true;
    }
    setSelection([relative]); return false;
  }
  function targets(relative) {
    // Right-click on an item outside the selection acts on that item alone (as in desktop file managers).
    if (relative && !ui.selected.has(relative)) setSelection([relative]);
    return [...ui.selected].filter(path => entryOf(path));
  }

  /* ───────── menu ───────── */
  function showMenu(entries, at) {
    closeItemMenu?.();
    const menu = q('#item-menu'); menu.replaceChildren(); menu.classList.add('file-menu'); menu.setAttribute('aria-label', '文件操作');
    for (const entry of entries) {
      if (entry === '-') { menu.append(element('div', 'menu-separator')); continue; }
      const button = element('button', 'menu-item' + (entry.danger ? ' danger' : '')); button.type = 'button'; button.setAttribute('role', 'menuitem');
      button.dataset.action = entry.id; button.disabled = Boolean(entry.disabled);
      button.append(icon(entry.glyph), element('span', 'menu-label', entry.label));
      if (entry.keys) button.append(element('kbd', 'menu-keys', entry.keys));
      button.addEventListener('click', () => { closeItemMenu(); entry.run(); });
      menu.append(button);
    }
    menu.classList.remove('hidden');
    const box = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(innerWidth - box.width - 8, at.x)) + 'px';
    menu.style.top = Math.max(8, Math.min(innerHeight - box.height - 8, at.y)) + 'px';
    menu.querySelector('button:not(:disabled)')?.focus();
  }
  function itemMenu(relative, at) {
    const paths = targets(relative); if (!paths.length) return;
    const one = paths.length === 1 ? entryOf(paths[0]) : null;
    const many = paths.length > 1;
    const folderTarget = one?.type === 'directory' ? paths[0] : null;
    const entries = [];
    if (one) entries.push({ id: 'open', glyph: one.type === 'directory' ? 'folder' : 'file', label: one.type === 'directory' ? '打开文件夹' : '打开', run: () => open(paths[0]) });
    entries.push({ id: 'download', glyph: 'download', label: one?.type === 'file' ? '下载' : many ? `下载 ${paths.length} 项（zip）` : '下载为 zip', run: () => downloadItems(paths) });
    entries.push('-');
    entries.push({ id: 'copy', glyph: 'copy', label: many ? `复制 ${paths.length} 项` : '复制', keys: mod + 'C', run: () => toClipboard('copy', paths) });
    entries.push({ id: 'cut', glyph: 'scissors', label: many ? `剪切 ${paths.length} 项` : '剪切', keys: mod + 'X', run: () => toClipboard('cut', paths) });
    if (ui.clipboard) entries.push({ id: 'paste', glyph: 'clipboard', label: folderTarget ? '粘贴到这个文件夹' : '粘贴到当前文件夹', keys: folderTarget ? '' : mod + 'V', run: () => paste(folderTarget ?? state.directory) });
    entries.push({ id: 'copy-path', glyph: 'link-file', label: many ? '复制这些路径' : '复制路径', run: () => copyPaths(paths) });
    entries.push('-');
    if (one) entries.push({ id: 'rename', glyph: 'pencil', label: '重命名', keys: 'F2', run: () => rename(paths[0]) });
    if (!ui.selecting) entries.push({ id: 'select', glyph: 'check', label: '选择多项', run: () => { ui.selecting = true; paint(); } });
    entries.push({ id: 'trash', glyph: 'trash', label: many ? `删除 ${paths.length} 项` : '删除', keys: isMac ? '⌘⌫' : 'Delete', danger: true, run: () => trashItems(paths) });
    showMenu(entries, at);
  }
  function blankMenu(at) {
    setSelection([]);
    showMenu([
      ...(ui.clipboard ? [{ id: 'paste', glyph: 'clipboard', label: `粘贴 ${ui.clipboard.paths.length} 项`, keys: mod + 'V', run: () => paste(state.directory) }, '-'] : []),
      { id: 'new-file', glyph: 'file-plus', label: '新建文件', run: () => q('#new-file').click() },
      { id: 'new-folder', glyph: 'folder-plus', label: '新建文件夹', run: () => q('#new-folder').click() },
      { id: 'upload', glyph: 'upload', label: '上传文件', run: () => q('#upload-button').click() },
      '-',
      { id: 'select-all', glyph: 'check', label: '全选', keys: mod + 'A', disabled: !visiblePaths().length, run: () => setSelection(visiblePaths()) },
      { id: 'copy-path', glyph: 'link-file', label: '复制当前文件夹路径', run: () => copyText(where(state.directory)) },
      { id: 'refresh', glyph: 'refresh', label: '刷新', run: () => refreshFiles().catch(error => toast(error.message)) },
      { id: 'trash-window', glyph: 'trash', label: '回收站…', run: () => openTrash() },
    ], at);
  }

  /* ───────── actions ───────── */
  function open(relative) {
    const item = entryOf(relative); if (!item) return;
    if (item.type === 'directory') { q('#file-filter').value = ''; refreshFiles(relative).catch(error => toast(error.message)); }
    else openFile(relative).catch(error => toast(error.message));
  }
  async function downloadItems(paths) {
    const held = token();
    const one = paths.length === 1 ? entryOf(paths[0]) : null;
    if (one?.type === 'file') return download(paths[0]);
    const query = paths.map(path => 'path=' + encodeURIComponent(path)).join('&');
    try {
      const plan = await api('/api/files/archive?check=1&' + query);   // limits and errors before the download starts
      if (!live(held)) return;
      const anchor = element('a'); anchor.href = '/api/files/archive?' + query; anchor.download = plan.filename; anchor.click();
      toast(`正在打包下载 ${plan.filename}（${plan.entries} 项）` + (plan.skipped ? `；${plan.skipped} 个符号链接没有打包` : '') + '。');
    } catch (error) { if (live(held)) toast('没有下载：' + error.message); }
  }
  function toClipboard(mode, paths) {
    ui.clipboard = { mode, paths: [...paths], from: state.directory };
    toast(`已${mode === 'cut' ? '剪切' : '复制'} ${paths.length} 项。打开目标文件夹，右键选择“粘贴”或按 ${mod}V。`);
    paint();
  }
  // Paths of the open editor follow a move or rename; an editor whose file left the workspace is closed.
  function followEditor(moves) {
    if (!state.editorPath) return;
    for (const { from, to } of moves) {
      if (state.editorPath === from || state.editorPath.startsWith(from + '/')) {
        state.editorPath = to + state.editorPath.slice(from.length);
        q('#editor-filename').textContent = baseName(state.editorPath);
        q('#editor-path').textContent = where(state.editorPath); q('#editor-path').title = where(state.editorPath);
      }
    }
  }
  const affectsEditor = paths => state.editorPath && paths.some(path => state.editorPath === path || state.editorPath.startsWith(path + '/'));
  function summary(result, verb) {
    const failed = result.failed || [];
    if (failed.length) toast(`${verb} ${result.done.length} 项；${failed.length} 项没有成功：${failed.map(item => baseName(item.path || item.id) + '（' + item.error + '）').join('；')}`);
    return failed.length === 0;
  }
  async function paste(to) {
    const clip = ui.clipboard; if (!clip || ui.busy) return;
    const held = token(); ui.busy = true; renderBar();
    try {
      if (clip.mode === 'copy') {
        const result = await api('/api/files/copy', { method: 'POST', json: { paths: clip.paths, to } });
        if (!live(held)) return;
        if (summary(result, '已粘贴')) toast(`已粘贴 ${result.done.length} 项到 ${where(to)}。`);
      } else {
        let result = await api('/api/files/move', { method: 'POST', json: { paths: clip.paths, to } });
        if (!live(held)) return;
        let moved = result.done;
        if (result.conflicts?.length) {
          const names = result.conflicts.map(baseName);
          if (await uiConfirm(`${where(to)} 里已经有同名项目：${names.join('、')}。\n\n保留两者？移过来的会自动改名为“名称 (2)”。`)) {
            if (!live(held)) return;
            const again = await api('/api/files/move', { method: 'POST', json: { paths: result.conflicts, to, conflict: 'rename' } });
            if (!live(held)) return;
            moved = [...moved, ...again.done]; result = { ...again, done: moved, failed: [...result.failed, ...again.failed] };
          } else result = { ...result, failed: [...result.failed, ...result.conflicts.map(path => ({ path, error: '同名，已跳过' }))] };
        }
        if (!live(held)) return;
        followEditor(moved);
        if (summary(result, '已移动')) toast(`已移动 ${moved.length} 项到 ${where(to)}。`);
        ui.clipboard = null;   // a cut is used once
      }
      await refreshFiles();
      if (!live(held)) return;
    } catch (error) { if (live(held)) toast('没有粘贴：' + error.message); }
    finally { if (live(held)) { ui.busy = false; paint(); } }
  }
  async function rename(relative) {
    const held = token();
    const name = await uiPrompt('新名称', baseName(relative));
    if (!live(held) || name === null || !name.trim() || name.trim() === baseName(relative)) return;
    try {
      const result = await api('/api/files/rename', { method: 'POST', json: { path: relative, name: name.trim() } });
      if (!live(held)) return;
      followEditor([result]); await refreshFiles(); if (!live(held)) return;
      setSelection([result.to]);
    } catch (error) { if (live(held)) toast('没有重命名：' + error.message); }
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch {   // plain http or no permission: the classic way
      const field = element('textarea'); field.value = text; field.style.position = 'fixed'; field.style.opacity = '0';
      document.body.append(field); field.select(); const ok = document.execCommand('copy'); field.remove();
      if (!ok) return toast('浏览器不允许写入剪贴板：' + text);
    }
    toast(text.includes('\n') ? `已复制 ${text.split('\n').length} 个路径。` : `已复制路径 ${text}`);
  }
  const copyPaths = paths => copyText(paths.map(where).join('\n'));
  async function trashItems(paths) {
    const held = token();
    if (!paths.length) return;
    const names = paths.map(baseName);
    const busy = (state.sessions || []).filter(session => !session.archived && paths.some(path => entryOf(path)?.type === 'directory' && (session.directory === path || session.directory?.startsWith(path + '/'))));
    const lines = [paths.length === 1 ? `把“${names[0]}”移到回收站？` : `把选中的 ${paths.length} 项移到回收站？（${names.slice(0, 5).join('、')}${paths.length > 5 ? ' 等' : ''}）`, '可以在回收站里还原。'];
    if (busy.length) lines.push(`注意：有 ${busy.length} 个对话或终端在这个文件夹里工作（${busy.slice(0, 3).map(session => session.name).join('、')}），移走后它们会找不到工作文件夹。`);
    if (affectsEditor(paths) && editorDirty()) lines.push('编辑器里这个文件还有没保存的修改，会被放弃。');
    if (!await uiConfirm(lines.join('\n\n')) || !live(held)) return;
    try {
      const result = await api('/api/files/trash', { method: 'POST', json: { paths } });
      if (!live(held)) return;
      const gone = result.done.map(item => item.path);
      if (affectsEditor(gone)) { state.editorOriginal = q('#editor').value; await closeEditor(); }
      if (ui.clipboard) ui.clipboard.paths = ui.clipboard.paths.filter(path => !gone.some(item => path === item || path.startsWith(item + '/')));
      if (ui.clipboard && !ui.clipboard.paths.length) ui.clipboard = null;
      summary(result, '已移到回收站');
      if (result.done.length) offerUndo(result.done);
      await refreshFiles();
    } catch (error) { if (live(held)) toast('没有删除：' + error.message); }
  }
  // “已移到回收站 · 撤销” for a few seconds in the bar above the list.
  function offerUndo(done) {
    clearTimeout(ui.undoTimer);
    ui.undo = done; ui.undoTimer = setTimeout(() => { ui.undo = null; renderBar(); }, 10_000);
    renderBar();
  }
  async function undo() {
    const items = ui.undo; if (!items) return;
    clearTimeout(ui.undoTimer); ui.undo = null; renderBar();
    const held = token();
    try {
      const result = await api('/api/trash/restore', { method: 'POST', json: { ids: items.map(item => item.id) } });
      if (!live(held)) return;
      if (summary(result, '已还原')) toast(`已还原 ${result.done.length} 项` + (result.done.some(item => item.renamed) ? '（原位置有同名项目，已改名）' : '') + '。');
      await refreshFiles();
    } catch (error) { if (live(held)) toast('没有还原：' + error.message); }
  }

  /* ───────── bar above the list: selection · clipboard · undo ───────── */
  function barButton(label, run, glyph, kind = '') {
    const button = element('button', 'file-bar-button ' + kind); button.type = 'button';
    if (glyph) button.append(icon(glyph)); button.append(element('span', '', label));
    button.addEventListener('click', run); return button;
  }
  function renderBar() {
    let bar = q('#file-bar');
    if (!bar) { bar = element('div', 'file-bar hidden'); bar.id = 'file-bar'; bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', '文件选择操作'); q('#file-list').before(bar); }
    bar.replaceChildren();
    const paths = [...ui.selected].filter(path => entryOf(path));
    if (ui.undo) {
      bar.append(element('span', 'file-bar-text', `已移到回收站 ${ui.undo.length} 项`), barButton('撤销', undo, 'history', 'accent'));
    } else if (paths.length > 1 || ui.selecting) {
      bar.append(element('span', 'file-bar-text', `已选 ${paths.length} 项`));
      if (paths.length) bar.append(barButton('下载', () => downloadItems(paths), 'download'), barButton('复制', () => toClipboard('copy', paths), 'copy'),
        barButton('剪切', () => toClipboard('cut', paths), 'scissors'), barButton('删除', () => trashItems(paths), 'trash', 'danger'));
      bar.append(barButton(ui.selecting ? '完成' : '取消', () => { ui.selecting = false; setSelection([]); }, null, 'plain'));
    } else if (ui.clipboard) {
      const verb = ui.clipboard.mode === 'cut' ? '剪切' : '复制';
      bar.append(element('span', 'file-bar-text', `已${verb} ${ui.clipboard.paths.length} 项`),
        barButton(ui.busy ? '粘贴中…' : '粘贴到这里', () => paste(state.directory), 'clipboard', 'accent'),
        barButton('清除', () => { ui.clipboard = null; paint(); }, null, 'plain'));
      bar.querySelector('.accent').disabled = ui.busy;
    }
    bar.classList.toggle('hidden', !bar.childElementCount);
  }

  /* ───────── 回收站 window ───────── */
  const ago = iso => {
    const ms = Date.now() - new Date(iso); if (!Number.isFinite(ms)) return '';
    const minutes = Math.round(ms / 60_000);
    return minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : minutes < 1440 ? `${Math.round(minutes / 60)} 小时前` : `${Math.round(minutes / 1440)} 天前`;
  };
  async function openTrash() {
    const dialog = q('#trash-dialog'); if (!dialog.open) dialog.showModal();
    q('#trash-list').replaceChildren(element('p', 'settings-loading', '正在读取回收站…'));
    const held = token();
    let data;
    try { data = await api('/api/trash'); }
    catch (error) { if (live(held)) q('#trash-list').replaceChildren(element('div', 'settings-error', error.message)); return; }
    if (!live(held) || !dialog.open) return;
    renderTrash(data.items);
  }
  function renderTrash(items) {
    const list = q('#trash-list'); list.replaceChildren();
    q('#trash-empty').disabled = !items.length;
    q('#trash-count').textContent = items.length ? `${items.length} 项` : '';
    if (!items.length) { list.append(element('p', 'menu-empty', '回收站是空的。')); return; }
    for (const item of items) {
      const row = element('div', 'trash-row'); row.dataset.id = item.id;
      const glyph = element('span', 'file-glyph'); glyph.append(icon(item.type === 'directory' ? 'folder' : 'file'));
      const text = element('div', 'trash-text');
      text.append(element('strong', '', item.name), element('small', '', `${item.originalPath ? '原位置 ' + where(parentOf(item.originalPath)) : '原位置未知'} · ${ago(item.deletedAt)}`));
      const restore = element('button', 'secondary small', '还原'); restore.type = 'button';
      restore.disabled = !item.originalPath;
      restore.addEventListener('click', () => trashAction('restore', [item]));
      const remove = element('button', 'icon-button danger-icon'); remove.type = 'button'; remove.title = '永久删除'; remove.setAttribute('aria-label', '永久删除 ' + item.name); remove.append(icon('trash'));
      remove.addEventListener('click', () => trashAction('purge', [item]));
      row.append(glyph, text, restore, remove); list.append(row);
    }
  }
  async function trashAction(kind, items, all = false) {
    const held = token();
    if (kind === 'purge' && !await uiConfirm(all ? '清空回收站？里面的所有项目都会被永久删除，无法恢复。' : `永久删除“${items[0].name}”？删除后无法恢复。`)) return;
    if (!live(held)) return;
    try {
      const result = await api(kind === 'restore' ? '/api/trash/restore' : '/api/trash/purge', { method: 'POST', json: all ? { all: true } : { ids: items.map(item => item.id) } });
      if (!live(held)) return;
      if (kind === 'restore' && summary(result, '已还原')) toast(`已还原到 ${where(result.done[0]?.path || '')}` + (result.done[0]?.renamed ? '（原位置有同名项目，已改名）' : '') + '。');
      if (kind === 'purge' && summary(result, '已永久删除')) toast(all ? '回收站已清空。' : '已永久删除。');
      await Promise.all([openTrash(), kind === 'restore' ? refreshFiles() : null]);
    } catch (error) { if (live(held)) toast(error.message); }
  }

  /* ───────── wiring ───────── */
  // Each row (renderFiles): right click, long press (touch) and the ⋯ button open the same menu.
  function bindRow(row, relative) {
    row.addEventListener('contextmenu', event => { event.preventDefault(); event.stopPropagation(); itemMenu(relative, { x: event.clientX, y: event.clientY }); });
    const more = row.querySelector('.file-more');
    more.addEventListener('click', event => { event.stopPropagation(); const box = more.getBoundingClientRect(); itemMenu(relative, { x: box.right - 220, y: box.bottom + 4 }); });
    let timer = 0; let start = null; let firedAt = 0;
    row.addEventListener('touchstart', event => {
      if (event.touches.length !== 1) return;
      start = { x: event.touches[0].clientX, y: event.touches[0].clientY };
      const held = token();
      timer = setTimeout(() => { timer = 0; if (!live(held)) return; firedAt = Date.now(); navigator.vibrate?.(10); itemMenu(relative, start); }, 520);
    }, { passive: true });
    row.addEventListener('touchcancel', () => { clearTimeout(timer); timer = 0; });
    row.addEventListener('touchmove', event => { if (timer && start && Math.hypot(event.touches[0].clientX - start.x, event.touches[0].clientY - start.y) > 10) { clearTimeout(timer); timer = 0; } }, { passive: true });
    // After a long press the finger lifting must neither close the menu (synthesized mousedown) nor open the item (click).
    row.addEventListener('touchend', event => { clearTimeout(timer); timer = 0; if (Date.now() - firedAt < 1500) event.preventDefault(); });
    row.addEventListener('click', event => { if (Date.now() - firedAt < 1500) { firedAt = 0; event.stopPropagation(); event.preventDefault(); } }, true);
  }
  const inFiles = () => document.activeElement?.closest?.('.files-section') && !document.activeElement.matches('input, textarea');
  function setup() {
    const list = q('#file-list');
    list.addEventListener('contextmenu', event => { if (event.target.closest('.file-row')) return; event.preventDefault(); blankMenu({ x: event.clientX, y: event.clientY }); });
    list.addEventListener('click', event => { if (!event.target.closest('.file-row') && !ui.selecting) setSelection([]); });
    document.addEventListener('keydown', event => {
      if (!inFiles() || !q('#item-menu').classList.contains('hidden') || document.querySelector('dialog[open]')) return;
      const key = event.key.toLowerCase(); const command = event.ctrlKey || event.metaKey;
      const paths = [...ui.selected].filter(path => entryOf(path));
      const handled = () => { event.preventDefault(); event.stopPropagation(); };
      if (command && key === 'a') { handled(); setSelection(visiblePaths()); }
      else if (command && key === 'c' && paths.length) { handled(); toClipboard('copy', paths); }
      else if (command && key === 'x' && paths.length) { handled(); toClipboard('cut', paths); }
      else if (command && key === 'v' && ui.clipboard) { handled(); paste(state.directory); }
      else if ((key === 'delete' || (isMac && command && key === 'backspace')) && paths.length) { handled(); trashItems(paths); }
      else if (key === 'f2' && paths.length === 1) { handled(); rename(paths[0]); }
      else if (key === 'escape' && (ui.selected.size || ui.selecting)) { handled(); ui.selecting = false; setSelection([]); }
      else if ((key === 'contextmenu' || (event.shiftKey && key === 'f10')) && document.activeElement.closest('.file-row')) {
        handled(); const row = document.activeElement.closest('.file-row'); const box = row.getBoundingClientRect(); itemMenu(row.dataset.path, { x: box.left + 24, y: box.bottom });
      }
    });
    // Files copied in the computer's file manager (or a screenshot) pasted into the files list are uploaded here.
    document.addEventListener('paste', event => {
      if (!inFiles() || ui.clipboard) return;
      const files = [...(event.clipboardData?.files || [])];
      if (!files.length) return;
      event.preventDefault(); uploadFiles(files).catch(error => toast(error.message));
    });
    q('#open-trash').addEventListener('click', openTrash);
    q('#trash-empty').addEventListener('click', () => trashAction('purge', [], true));
    q('#trash-close').addEventListener('click', () => q('#trash-dialog').close());
    // Menu: arrow keys between enabled items.
    q('#item-menu').addEventListener('keydown', event => {
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      const items = [...q('#item-menu').querySelectorAll('.menu-item:not(:disabled)')]; if (!items.length) return;
      event.preventDefault(); const index = items.indexOf(document.activeElement);
      items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    });
  }
  // Logout / account switch: nothing of the previous login survives.
  function reset() {
    ui.epoch++; clearTimeout(ui.undoTimer);
    if (typeof closeItemMenu === 'function') closeItemMenu();
    Object.assign(ui, { selected: new Set(), anchor: null, dir: null, selecting: false, clipboard: null, undo: null, busy: false });
    q('#file-bar')?.replaceChildren(); q('#file-bar')?.classList.add('hidden');
    q('#trash-list')?.replaceChildren(); q('#trash-dialog')?.open && q('#trash-dialog').close();
  }
  return { setup, reset, prune, paint, click, bindRow, openTrash, isSelected: relative => ui.selected.has(relative), isCut: relative => ui.clipboard?.mode === 'cut' && ui.clipboard.paths.includes(relative) };
})();
