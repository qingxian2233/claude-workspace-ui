// What the page gets of a conversation: only what it displays, and only one page at a time.
//
// Claude Code's transcripts also hold every image as base64 (twice: in the tool result and in toolUseResult),
// whole files before each edit, and thinking signatures. The page shows none of that, yet it was over 95 % of
// the transfer. Transcripts are append-only, so a byte offset at the start of a line is a stable page cursor.
import { promises as fsp } from 'node:fs';

export const PAGE_BYTES = 128 * 1024;
const PAGE_MESSAGES = 200;
const CHUNK_BYTES = 256 * 1024;
// The limits of public/chat.js (inputs 8000, results 12000 characters). One more input character lets it mark the cut.
const INPUT_CHARS = 8001;
const RESULT_CHARS = 12_000;
const WHOLE_INPUTS = new Set(['prompt', 'plan', 'questions', 'todos']);   // shown in full

function slimInput(value) {
  if (typeof value === 'string') return value.length > INPUT_CHARS ? value.slice(0, INPUT_CHARS) : value;
  if (Array.isArray(value)) return value.map(slimInput);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, WHOLE_INPUTS.has(key) ? item : slimInput(item)]));
  return value;
}
function slimResult(block, structured) {
  let text = typeof block.content === 'string' ? block.content
    : (Array.isArray(block.content) ? block.content : []).map(part => part?.type === 'text' ? part.text : part?.type === 'image' ? '[图片]' : '').join('\n');
  if (!text && typeof structured?.stdout === 'string') text = structured.stdout + (structured.stderr ? '\n' + structured.stderr : '');
  return { type: 'tool_result', tool_use_id: block.tool_use_id, ...(block.is_error ? { is_error: true } : {}),
    content: text.slice(0, RESULT_CHARS), ...(text.length > RESULT_CHARS ? { full_length: text.length } : {}) };
}
function slimBlock(block, structured) {
  switch (block?.type) {
    case 'text': return { type: 'text', text: block.text };
    case 'thinking': return { type: 'thinking', thinking: block.thinking };
    case 'tool_use': case 'server_tool_use': return { type: block.type, id: block.id, name: block.name, input: slimInput(block.input) };
    case 'tool_result': return slimResult(block, structured);
    default: return { type: block?.type };
  }
}
// An SDK message as the page needs it. The argument is not changed.
export function slimMessage(message) {
  if (message.type === 'system') return { type: 'system', subtype: message.subtype };
  if (message.type !== 'user' && message.type !== 'assistant') return message;
  const { tool_use_result: structured, ...rest } = message; const inner = message.message || {};
  let content = inner.content;
  if (message.type === 'user' && message.parent_tool_use_id) content = [];   // a subagent's own tool results are not shown
  else if (Array.isArray(content)) content = content.map(block => slimBlock(block, structured));
  return { ...rest, message: { id: inner.id, role: inner.role, model: inner.model, content } };
}

// Complete lines of [0, end), last one first.
async function* linesBackward(handle, end) {
  let position = end, lineEnd = end, parts = [];
  while (position > 0) {
    const length = Math.min(CHUNK_BYTES, position); position -= length;
    const chunk = Buffer.alloc(length); let filled = 0;
    while (filled < length) { const { bytesRead } = await handle.read(chunk, filled, length - filled, position + filled); if (!bytesRead) throw new Error('The transcript became shorter while it was read'); filled += bytesRead; }
    let stop = length;
    for (let at = chunk.lastIndexOf(10); at >= 0; at = at ? chunk.lastIndexOf(10, at - 1) : -1) {
      const start = position + at + 1;
      if (start < lineEnd) yield { start, text: Buffer.concat([chunk.subarray(at + 1, stop), ...parts]).toString('utf8') };
      parts = []; stop = at; lineEnd = position + at;
    }
    parts.unshift(chunk.subarray(0, stop));
  }
  if (lineEnd > 0) yield { start: 0, text: Buffer.concat(parts).toString('utf8') };
}
// The newest messages before the byte offset `before`. `toMessage` turns a transcript entry into an SDK message
// or null. The returned `before` is the cursor of the next older page, null at the beginning.
export async function readPage(file, { before = Infinity, toMessage, pageBytes = PAGE_BYTES, exact = false }) {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat(); const end = Math.min(before, size);
    if (exact) {   // a cursor sent by a browser must be one of ours
      const last = Buffer.alloc(1);
      if (before > size || !(await handle.read(last, 0, 1, before - 1)).bytesRead || last[0] !== 10) return null;
    }
    const messages = []; const open = new Set(); let bytes = 0, cursor = 0;
    for await (const { start, text } of linesBackward(handle, end)) {
      let entry; try { entry = JSON.parse(text); } catch { continue; }
      const found = entry && toMessage(entry); if (!found) continue;
      const message = slimMessage(found); messages.push(message); bytes += Buffer.byteLength(JSON.stringify(message));
      for (const block of Array.isArray(message.message.content) ? message.message.content : []) {
        if (block.type === 'tool_result') open.add(block.tool_use_id); else if (block.type === 'tool_use') open.delete(block.id);
      }
      // Never cut between a tool call and its result, unless the call is nowhere near.
      const full = Math.max(bytes / pageBytes, messages.length / PAGE_MESSAGES);
      if (full >= 4 || (full >= 1 && !open.size)) { cursor = start; break; }
    }
    return { messages: messages.reverse(), before: cursor || null, truncated: cursor > 0 };
  } finally { await handle.close(); }
}
