'use strict';
/* 对话导航（v1.6.0）: a thin rail on the left of the conversation, one tick per question you asked.
   Hover (or focus, or tap on touch screens) expands it into a list of those questions; clicking one scrolls
   to that turn and briefly highlights it; the tick of the turn you are reading is lit.
   It only reads the page (the visible thread's .msg-user bubbles) and never changes the conversation. */
const TurnRail = (() => {
  const q = selector => document.querySelector(selector);
  const ui = { items: [], signature: '', active: -1, frame: 0, openTimer: 0, closeTimer: 0 };
  const MIN_TURNS = 2;   // one question needs no navigation

  // The questions on screen, oldest first; text is the bubble's first line (attachments-only → their names).
  function collect() {
    return [...q('#chat-thread').querySelectorAll('.msg-user')].map(wrap => {
      const bubble = wrap.querySelector('.bubble');
      let text = (bubble?.textContent || '').trim().split('\n').find(line => line.trim()) || '';
      if (!text) {
        const files = [...wrap.querySelectorAll('.msg-attachment')].map(chip => chip.textContent.trim()).filter(Boolean);
        text = files.length ? '[附件] ' + files.join('、') : '（空消息）';
      }
      return { wrap, text: text.replace(/\s+/g, ' ').slice(0, 160), pending: wrap.classList.contains('queued') || wrap.classList.contains('sending') };
    });
  }
  function schedule() { if (!ui.frame) ui.frame = requestAnimationFrame(() => { ui.frame = 0; refresh(); }); }
  function refresh() {
    const rail = q('#turn-rail'); if (!rail) return;
    const panelShown = !q('#chat-panel')?.classList.contains('hidden');
    const items = panelShown ? collect() : [];
    const signature = items.map(item => item.text + (item.pending ? '…' : '')).join('\u0001');
    rail.classList.toggle('hidden', items.length < MIN_TURNS);
    if (signature !== ui.signature || items.some((item, index) => item.wrap !== ui.items[index]?.wrap)) {
      ui.signature = signature; ui.items = items; render();
    }
    track();
  }
  function render() {
    const list = q('#turn-rail-list'); list.replaceChildren();
    const truncated = Boolean(q('#chat-thread .history-more'));
    q('#turn-rail-count').textContent = `${ui.items.length} 轮` + (truncated ? ' · 更早的未加载' : '');
    ui.items.forEach((item, index) => {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'turn-rail-item' + (item.pending ? ' pending' : '');
      button.dataset.index = index; button.title = item.text;
      const tick = document.createElement('span'); tick.className = 'turn-rail-tick';
      const number = document.createElement('span'); number.className = 'turn-rail-number'; number.textContent = index + 1;
      const text = document.createElement('span'); text.className = 'turn-rail-text'; text.textContent = item.text;
      button.setAttribute('aria-label', `第 ${index + 1} 轮：${item.text}`);
      button.append(tick, number, text);
      button.addEventListener('click', event => { event.stopPropagation(); go(index); });
      list.append(button);
    });
    ui.active = -1; track();
  }
  // The turn you are reading: the last question whose top is above ~35% of the visible area.
  function track() {
    if (!ui.items.length) return;
    const scroll = q('#chat-scroll'); const box = scroll.getBoundingClientRect();
    const line = box.top + scroll.clientHeight * 0.35;
    let active = 0;
    ui.items.forEach((item, index) => { if (item.wrap.getBoundingClientRect().top <= line) active = index; });
    if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 4) active = ui.items.length - 1;
    if (active === ui.active) return;
    ui.active = active;
    const list = q('#turn-rail-list');
    for (const button of list.children) button.classList.toggle('active', Number(button.dataset.index) === active);
    const current = list.children[active];
    if (current && !q('#turn-rail').classList.contains('open')) current.scrollIntoView({ block: 'nearest' });
  }
  function go(index) {
    const item = ui.items[index]; if (!item) return;
    item.wrap.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    item.wrap.classList.remove('turn-rail-flash'); void item.wrap.offsetWidth; item.wrap.classList.add('turn-rail-flash');
    setTimeout(() => item.wrap.classList.remove('turn-rail-flash'), 1600);
    close(true);
  }
  // Open after a short hover (no flicker when the pointer just passes by); close a moment after it leaves.
  function open() { clearTimeout(ui.closeTimer); q('#turn-rail').classList.add('open'); q('#turn-rail-list').children[ui.active]?.scrollIntoView({ block: 'nearest' }); }
  function close(now = false) {
    clearTimeout(ui.openTimer); clearTimeout(ui.closeTimer);
    const shut = () => { if (!q('#turn-rail').matches(':focus-within') || now) q('#turn-rail').classList.remove('open'); };
    if (now) shut(); else ui.closeTimer = setTimeout(shut, 260);
  }
  function setup() {
    const rail = q('#turn-rail'); if (!rail) return;
    new MutationObserver(schedule).observe(q('#chat-thread'), { childList: true, subtree: true, characterData: true });
    new MutationObserver(schedule).observe(q('#chat-panel'), { attributes: true, attributeFilter: ['class'] });
    q('#chat-scroll').addEventListener('scroll', () => { if (!ui.frame) ui.frame = requestAnimationFrame(() => { ui.frame = 0; track(); }); }, { passive: true });
    rail.addEventListener('mouseenter', () => { clearTimeout(ui.closeTimer); ui.openTimer = setTimeout(open, 110); });
    rail.addEventListener('mouseleave', () => close());
    rail.addEventListener('focusin', open);
    rail.addEventListener('focusout', () => setTimeout(() => { if (!rail.matches(':focus-within') && !rail.matches(':hover')) close(true); }, 0));
    // Touch screens have no hover: the first tap opens the list, a tap on a question goes there.
    rail.addEventListener('click', event => { if (!rail.classList.contains('open')) { event.preventDefault(); event.stopPropagation(); open(); } }, true);
    document.addEventListener('pointerdown', event => { if (rail.classList.contains('open') && !rail.contains(event.target)) close(true); });
    rail.addEventListener('keydown', event => {
      if (event.key === 'Escape') { close(true); q('#composer-input')?.focus(); return; }
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      const buttons = [...q('#turn-rail-list').children]; const index = buttons.indexOf(document.activeElement);
      event.preventDefault(); buttons[Math.max(0, Math.min(buttons.length - 1, (index < 0 ? ui.active : index) + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
    });
    schedule();
  }
  document.addEventListener('DOMContentLoaded', setup);
  return { refresh: schedule, get items() { return ui.items.map(item => item.text); }, get active() { return ui.active; } };
})();
