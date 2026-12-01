'use strict';
/* Small, dependency-free Markdown renderer for chat messages.
   Builds DOM nodes only (never innerHTML), so model output cannot inject markup.
   Supports: headings, paragraphs, emphasis, inline code, links, fenced code (with a
   light highlighter and copy button), lists (nested), task items, blockquotes,
   tables, horizontal rules. Unclosed fences render as code (useful while streaming). */
const Markdown = (() => {
  const h = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const SAFE_LINK = /^(https?:|mailto:)/i;

  function inline(text, parent) {
    // Order matters: code spans first so their content is literal.
    const pattern = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([^*]+?)\*\*|__([^_]+?)__|~~([^~]+?)~~|\*([^*\s][^*]*?)\*|(?<![\w])_([^_\s][^_]*?)_(?![\w])|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
    let last = 0, match;
    while ((match = pattern.exec(text))) {
      if (match.index > last) appendText(parent, text.slice(last, match.index));
      if (match[1]) parent.append(h('code', 'md-code-inline', match[2].replace(/^ (.*) $/, '$1')));
      else if (match[3] || match[4]) { const node = h('strong'); inline(match[3] || match[4], node); parent.append(node); }
      else if (match[5]) { const node = h('del'); inline(match[5], node); parent.append(node); }
      else if (match[6] || match[7]) { const node = h('em'); inline(match[6] || match[7], node); parent.append(node); }
      else if (match[8]) parent.append(link(match[9], match[8]));
      else if (match[10]) parent.append(link(match[10], match[10]));
      last = pattern.lastIndex;
    }
    if (last < text.length) appendText(parent, text.slice(last));
  }
  function appendText(parent, value) {
    const parts = value.split('\n');
    parts.forEach((part, index) => { if (index) parent.append(h('br')); if (part) parent.append(document.createTextNode(part)); });
  }
  function link(href, label) {
    if (!SAFE_LINK.test(href)) { const span = h('span', 'md-link-text'); inline(label, span); return span; }
    const anchor = h('a'); anchor.href = href; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
    anchor.title = href; inline(label, anchor); return anchor;
  }

  const KEYWORDS = new Set(('if else elif for while do return function def class import from export const let var new try catch except finally throw raise with as in of not and or is None null undefined true false True False async await yield lambda pass break continue switch case default struct enum impl fn pub use mod match self this static public private protected void int float double char bool string package func go type interface extends implements').split(' '));
  function highlight(code, language) {
    const fragment = document.createDocumentFragment();
    if (code.length > 60000 || /^(text|plain|txt|output|log)$/i.test(language || '')) { fragment.append(code); return fragment; }
    const hashComments = /^(py|python|sh|bash|shell|zsh|yaml|yml|toml|r|rb|ruby|perl|dockerfile|make|makefile|conf|ini)$/i.test(language || '');
    const token = hashComments
      ? /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][\w]*)/g
      : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g;
    let last = 0, match;
    while ((match = token.exec(code))) {
      if (match.index > last) fragment.append(code.slice(last, match.index));
      const [whole, comment, string, number, word] = match;
      if (comment) fragment.append(h('span', 'tok-comment', comment));
      else if (string) fragment.append(h('span', 'tok-string', string));
      else if (number) fragment.append(h('span', 'tok-number', number));
      else if (word && KEYWORDS.has(word)) fragment.append(h('span', 'tok-keyword', word));
      else if (word && code[token.lastIndex] === '(') fragment.append(h('span', 'tok-function', word));
      else fragment.append(whole);
      last = token.lastIndex;
    }
    if (last < code.length) fragment.append(code.slice(last));
    return fragment;
  }
  function codeBlock(code, language, open) {
    const wrap = h('div', 'md-codeblock' + (open ? ' streaming' : ''));
    const head = h('div', 'md-codeblock-head');
    head.append(h('span', 'md-codeblock-lang', language || 'text'));
    const copy = h('button', 'md-copy', '复制'); copy.type = 'button';
    copy.addEventListener('click', () => {
      navigator.clipboard.writeText(code).then(() => { copy.textContent = '已复制'; setTimeout(() => { copy.textContent = '复制'; }, 1600); })
        .catch(() => { copy.textContent = '复制失败'; });
    });
    head.append(copy);
    const pre = h('pre'); const codeNode = h('code'); codeNode.append(highlight(code, language)); pre.append(codeNode);
    wrap.append(head, pre); return wrap;
  }
  const isFence = line => /^\s{0,3}(```+|~~~+)/.exec(line);
  const isHeading = line => /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
  const isRule = line => /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line);
  const isQuote = line => /^\s{0,3}>\s?/.test(line);
  const listMarker = line => /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line);
  const isTableSep = line => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
  const splitRow = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));

  function blocks(lines, parent) {
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      const fence = isFence(line);
      if (fence) {
        const marker = fence[1]; const language = line.slice(line.indexOf(marker) + marker.length).trim().split(/\s+/)[0];
        const body = []; i++;
        let closed = false;
        while (i < lines.length) {
          if (new RegExp('^\\s{0,3}' + marker[0] + '{' + marker.length + ',}\\s*$').test(lines[i])) { closed = true; i++; break; }
          body.push(lines[i]); i++;
        }
        parent.append(codeBlock(body.join('\n'), language, !closed)); continue;
      }
      const heading = isHeading(line);
      if (heading) { const node = h('h' + Math.min(6, heading[1].length + 1), 'md-h'); inline(heading[2], node); parent.append(node); i++; continue; }
      if (isRule(line)) { parent.append(h('hr')); i++; continue; }
      if (isQuote(line)) {
        const body = [];
        while (i < lines.length && lines[i].trim() && isQuote(lines[i])) { body.push(lines[i].replace(/^\s{0,3}>\s?/, '')); i++; }
        const quote = h('blockquote'); blocks(body, quote); parent.append(quote); continue;
      }
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const header = splitRow(line); const align = splitRow(lines[i + 1]).map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : '');
        const table = h('table'); const thead = h('thead'); const tr = h('tr');
        header.forEach((cell, index) => { const th = h('th'); if (align[index]) th.style.textAlign = align[index]; inline(cell, th); tr.append(th); });
        thead.append(tr); table.append(thead); const tbody = h('tbody'); i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          const row = h('tr'); splitRow(lines[i]).forEach((cell, index) => { const td = h('td'); if (align[index]) td.style.textAlign = align[index]; inline(cell, td); row.append(td); });
          tbody.append(row); i++;
        }
        table.append(tbody); const scroll = h('div', 'md-table'); scroll.append(table); parent.append(scroll); continue;
      }
      const marker = listMarker(line);
      if (marker) { i = list(lines, i, parent); continue; }
      const para = [];
      while (i < lines.length && lines[i].trim() && !isFence(lines[i]) && !isHeading(lines[i]) && !isQuote(lines[i]) && !isRule(lines[i])
        && !(listMarker(lines[i]) && para.length === 0) && !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))) {
        if (para.length && listMarker(lines[i])) break;
        para.push(lines[i].replace(/^\s+/, '')); i++;
      }
      const p = h('p'); inline(para.join('\n'), p); parent.append(p);
    }
  }
  function list(lines, start, parent) {
    const first = listMarker(lines[start]);
    const indent = first[1].length; const ordered = /\d/.test(first[2]);
    const node = h(ordered ? 'ol' : 'ul');
    if (ordered && parseInt(first[2], 10) !== 1) node.start = parseInt(first[2], 10);
    let i = start;
    while (i < lines.length) {
      const marker = listMarker(lines[i]);
      if (!marker || marker[1].length !== indent || /\d/.test(marker[2]) !== ordered) break;
      const item = h('li'); const body = [marker[3]]; i++;
      while (i < lines.length) {
        const next = lines[i];
        const nextMarker = listMarker(next);
        if (nextMarker && nextMarker[1].length <= indent) break;
        if (!next.trim()) { if (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) && !listMarker(lines[i + 1]) || (listMarker(lines[i + 1]) && listMarker(lines[i + 1])[1].length > indent))) { body.push(''); i++; continue; } break; }
        if (!/^\s/.test(next) && !nextMarker) { body.push(next); i++; continue; }
        body.push(next.replace(new RegExp('^\\s{0,' + (indent + 4) + '}'), '')); i++;
      }
      const task = /^\[([ xX])\]\s+/.exec(body[0]);
      if (task) { const box = h('span', 'md-task' + (task[1] !== ' ' ? ' done' : ''), task[1] !== ' ' ? '✓' : ''); item.classList.add('task'); item.append(box); body[0] = body[0].slice(task[0].length); }
      if (body.length === 1) inline(body[0], item); else blocks(body, item);
      node.append(item);
    }
    parent.append(node);
    return i;
  }
  function render(source, target) {
    const root = target || h('div');
    root.replaceChildren();
    blocks(String(source || '').replace(/\r\n?/g, '\n').split('\n'), root);
    return root;
  }
  return { render, highlight };
})();
