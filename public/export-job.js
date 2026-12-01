// Reuse the signed-in account's Shell API without Docker or host access.
function encode(value) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)));
}
export function exportCommand(script, source, nonce) {
  const payload = encode(JSON.stringify({ source, nonce }));
  const bundle = encode(JSON.stringify({ script: encode(script), payload }));
  const delimiter = 'CW_SCRIPT_' + nonce.replaceAll('-', '');
  const bootstrap = "import base64,json,sys;p=json.loads(base64.b64decode(sys.stdin.buffer.read()));sys.argv=['export-file.py',p['payload']];exec(base64.b64decode(p['script']))";
  // Keep every terminal input line below the kernel's canonical-input limit.
  return `python3 -c "${bootstrap}" <<'${delimiter}'\r${bundle.match(/.{1,512}/g).join('\r')}\r${delimiter}\rexit\r`;
}
export function exportResult(output, nonce) {
  const text = output.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\r\n]/g, '');
  const start = text.indexOf(`CW_EXPORT_${nonce}:`);
  if (start < 0) return null;
  const payload = text.slice(start + `CW_EXPORT_${nonce}:`.length).split(':CW_EXPORT_END');
  if (payload.length < 2) return null;
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload[0]), c => c.charCodeAt(0))));
}
export async function runFileExport({ api, source, script, socketURL, makeSocket = url => new WebSocket(url),
  nonce = crypto.randomUUID(), timeout = 120000 }) {
  let session, socket, timer;
  try {
    session = await api('/api/sessions', { method: 'POST', json: { kind: 'shell', name: '文件导出（自动）' } });
    const url = new URL(socketURL);
    url.searchParams.set('session', session.id); url.searchParams.set('cols', '400'); url.searchParams.set('rows', '32');
    return await new Promise((resolve, reject) => {
      let output = '', started = false, complete = false;
      const fail = error => { if (!complete) { complete = true; Object.defineProperty(error, 'terminalOutput', { value: output }); reject(error); } };
      timer = setTimeout(() => fail(new Error('导出超时，请检查文件大小后重试。')), timeout);
      socket = makeSocket(url.href);
      socket.addEventListener('message', event => {
        if (complete) return;
        try {
          const data = JSON.parse(String(event.data));
          if (data.type === 'ready') socket.send(JSON.stringify({ type: 'input', data: `printf 'CW_%s_%s\\n' 'EXPORT_READY' '${nonce}'\r` }));
          if (data.type === 'output') {
            output = (output + data.data).slice(-512 * 1024);
            // The WebSocket can open before tmux has placed its PTY in raw
            // mode. A short Shell round trip prevents lost long paste input.
            if (!started && output.includes(`CW_EXPORT_READY_${nonce}`)) {
              started = true;
              socket.send(JSON.stringify({ type: 'input', data: exportCommand(script, source, nonce) }));
            }
            const result = exportResult(output, nonce);
            if (result) {
              if (!result.ok) return fail(new Error(result.error || '导出失败。'));
              if (!/^exports\/[^/]+$/.test(result.path || '') || !Number.isSafeInteger(result.size)) throw new Error('导出结果无效。');
              complete = true; resolve(result);
            }
          }
        } catch (error) { fail(error); }
      });
      socket.addEventListener('error', () => fail(new Error('文件导出连接失败，请重试。')));
      socket.addEventListener('close', () => fail(new Error('文件导出连接已断开，请重试。')));
    });
  } finally {
    clearTimeout(timer);
    socket?.close();
    // Clean up only this dedicated session, never the active user terminal.
    if (session) await api('/api/sessions/' + session.id, { method: 'DELETE' }).catch(() => {});
  }
}
