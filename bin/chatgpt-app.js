// Reads the ChatGPT desktop app (which is also the Codex app: one Electron window).
//
// The app is started with --remote-debugging-port=0 (scripts/install-chatgpt-app.sh
// puts that in its launcher). Chromium then writes the port it picked to
// <profile>/DevToolsActivePort, listening on 127.0.0.1 only. We connect to the app's own
// page, ask whether it has focus, and run the browser extension's extract() inside it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROFILES = [path.join(os.homedir(), '.config', 'Codex'), path.join(os.homedir(), '.config', 'ChatGPT')];
const EXTRACT_JS = path.join(__dirname, '..', 'extension', 'browser', 'background.js');

function endpoint() {
  for (const dir of PROFILES) {
    try {
      const [port] = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n');
      let pid = 0;
      try { pid = parseInt(fs.readlinkSync(path.join(dir, 'SingletonLock')).split('-').pop(), 10) || 0; } catch { /* ignore */ }
      if (pid) { try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') continue; } }
      if (+port > 0) return { port: +port, pid };
    } catch { /* not this one */ }
  }
  return null;
}

// target 'shell': the app's own page (app://). 'web': its embedded chatgpt.com page, which
// carries your sign-in and can ask chatgpt.com for a conversation.
async function evaluate(port, expression, timeout = 20000, target = 'shell') {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) })).json();
  const page = target === 'web'
    ? pages.find((p) => p.type === 'webview' && /^https:\/\/chatgpt\.com\//.test(p.url))
    : pages.find((p) => p.type === 'page' && /^app:/.test(p.url)) || pages.find((p) => p.type === 'page');
  if (!page) throw new Error(target === 'web' ? 'no web page' : 'The ChatGPT app has no window open.');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    const t = setTimeout(() => { ws.close(); reject(new Error('The app took too long to answer.')); }, timeout);
    ws.onerror = () => { clearTimeout(t); reject(new Error('Could not reach the ChatGPT app.')); };
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id !== 1) return;
      clearTimeout(t); ws.close();
      if (d.error || d.result?.exceptionDetails) return reject(new Error(d.error?.message || d.result.exceptionDetails.exception?.description || 'The page failed.'));
      resolve(d.result.result.value);
    };
  });
}

async function focused() {
  const e = endpoint();
  if (!e) return null;
  try { return !!(await evaluate(e.port, 'document.hasFocus()', 700)); } catch { return null; }
}

// extract() is self-contained; the app's page (app://, no hostname) has its own entry in its CHATS table.
function extractSource() {
  const src = fs.readFileSync(EXTRACT_JS, 'utf8');
  const at = src.indexOf('async function extract()');
  if (at < 0) throw new Error('extract() not found.');
  return src.slice(at);
}

// Plain fallback when the page isn't laid out like chatgpt.com (a Codex thread):
// whatever the main area shows, as text.
const FALLBACK = `(() => {
  const root = document.querySelector('main') || document.body;
  const text = root.innerText.trim();
  return text ? { kind: 'text', title: document.title || 'ChatGPT', content: text } : null;
})()`;

// The id of the conversation open in the app (its sidebar marks the selected one).
const CONV_ID = `document.querySelector('[aria-current="page"]')?.closest('[data-sidebar-chatgpt-conversation-key]')?.dataset.sidebarChatgptConversationKey?.replace(/^.*:/, "") || null`;

async function capture() {
  const e = endpoint();
  if (!e) return { error: 'The ChatGPT app is not running with its reading port. Run scripts/install-chatgpt-app.sh, then restart the app.' };
  try {
    let r = null;
    // Best: ask chatgpt.com for the conversation, as the browser extension does. Its
    // text is the original Markdown, so cards, grids and pictures come out as ChatGPT draws them.
    try {
      const id = await evaluate(e.port, CONV_ID, 3000);
      if (id) {
        const src = extractSource().replace(/location\.pathname/g, `'/c/${id}'`);
        const w = await evaluate(e.port, `(${src.replace(/^async function extract/, 'async function')})()`, 30000, 'web');
        if (w?.chat === 'ChatGPT' && w.content) r = { ...w, url: `https://chatgpt.com/c/${id}` };
      }
    } catch { /* the page the app embeds isn't there or isn't signed in: read the screen instead */ }
    if (!r) {
      r = await evaluate(e.port, `(${extractSource().replace(/^async function extract/, 'async function')})()`, 25000);
      if (r?.chat !== 'ChatGPT') { const f = await evaluate(e.port, FALLBACK, 5000); if (f) r = { ...f, chat: 'ChatGPT' }; }
    }
    if (!r || r.error) return { error: r?.error || 'Nothing to read in the ChatGPT app.' };
    return r;
  } catch (err) { return { error: err.message }; }
}

module.exports = { endpoint, focused, capture, evaluate };

if (require.main === module) {
  const e = endpoint();
  if (process.argv[2] === '--dump') evaluate(e.port, 'document.documentElement.outerHTML').then(console.log, (x) => console.error(x.message));
  else capture().then((r) => console.log(JSON.stringify(r).slice(0, 1500)));
}
