#!/usr/bin/env node
'use strict';
// Glass Reader on Windows: what main.js is in the Electron app, for Windows PCs where
// Electron can't run (Smart App Control blocks its unsigned electron.exe). Everything
// here runs on signed parts: Node, Windows PowerShell and Microsoft's WebView2.
//
//   reader.js  ── stdin/stdout ──  host.ps1 / host.cs   the window, shortcuts, tray icon
//      │
//      ├── http://127.0.0.1:<port>/<secret>/   the page (renderer/), documents, images
//      └── \\.\pipe\glass-reader-<user>        commands from claude-read, the Claude hook,
//                                              glass-reader.cmd (same arguments as main.js)
//
// Usage: node windows/reader.js [--background | --toggle | --show | --hide | --quit |
//                                --claude-picker | --pick-list=FILE | --queue FILE | --error=TEXT | FILE]
//        first start only: --toggle-key=Control+Alt+R --read-key=Control+Alt+C ('none' for none)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const claude = require('../bin/claude-to-reader.js');
const codex = require('../bin/codex-to-reader.js');
const shared = require('../bin/shared-store.js');
const focus = require('../bin/read-focused.js');

const ROOT = path.join(__dirname, '..');
const MAX_BYTES = 300 * 1024 * 1024;
const CACHE = path.join(os.homedir(), '.cache', 'glass-reader');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.md': 'text/markdown; charset=utf-8', '.map': 'application/json',
  '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.wasm': 'application/wasm',
};

// GR_DEBUG=1 logs to stdout and ~/.cache/glass-reader/debug.log, and turns on DevTools (F12).
const DEBUG = !!process.env.GR_DEBUG;
const debug = (...a) => {
  if (!DEBUG) return;
  const line = `${new Date().toTimeString().slice(0, 8)} [win] ${a.join(' ')}`;
  console.log(line);
  try { fs.mkdirSync(CACHE, { recursive: true }); fs.appendFileSync(path.join(CACHE, 'debug.log'), line + '\n'); } catch { /* ignore */ }
};

// ---------- arguments (as in main.js) ----------

function parseArgs(argv, cwd = process.cwd()) {
  const out = { action: null, file: null };
  for (const a of argv) {
    if (a.startsWith('--capture=')) { out.action = 'capture'; out.capture = a.slice(10); continue; } // GR_DEBUG only
    if (a === '--toggle') out.action = 'toggle';
    else if (a === '--show') out.action = 'show';
    else if (a === '--hide') out.action = 'hide';
    else if (a === '--quit') out.action = 'quit';
    else if (a === '--queue') out.action = 'queue';
    else if (a === '--background') out.action = 'background';
    else if (a === '--claude-picker') out.action = 'picker';
    else if (a.startsWith('--pick-list=')) { out.action = 'pick-list'; out.list = a.slice(12); } // VS Code's choices (read-focused.js)
    else if (a === '--fetching') out.action = 'fetching';
    else if (a.startsWith('--note=')) out.note = a.slice(7); // "title\nwords" from the Claude hook
    else if (a.startsWith('--error=')) { out.action = 'error'; out.error = a.slice(8); }
    else if (a.startsWith('--toggle-key=')) out.toggleKey = a.slice(13);
    else if (a.startsWith('--read-key=')) out.readKey = a.slice(11);
    else if (!a.startsWith('-')) {
      const p = path.resolve(cwd, a);
      try { if (fs.statSync(p).isFile()) out.file = p; } catch { /* not a file */ }
    }
  }
  return out;
}

// ---------- state ----------

const token = crypto.randomBytes(18).toString('base64url');
let base = ''; // http://127.0.0.1:<port>/<token>
let host = null;
let hostReady = false;
let rendererReady = false;
let visible = false;
let inbox = null; // a new Claude answer waiting to be read
let queuedPath = null;
let pickerPending = false;
let lastOpenAt = 0;
const hotkeys = { toggle: 'Control+Alt+R', read: 'Control+Alt+C' };
const files = new Map(); // id -> path: the documents the page may fetch
const dialogs = new Map(); // open-file dialog id -> reply
let wallpaper = null;
let backdrop = null; // the screen as it was when the reader last came up (host.cs)
let backdropCount = 0;

const cmd = (o) => { if (host && !host.stdin.destroyed) host.stdin.write(JSON.stringify(o) + '\n'); };
const post = (m) => cmd({ c: 'post', json: JSON.stringify(m) });
const send = (ch, ...args) => post({ kind: 'event', ch, args });

// A document for the page: its bytes are fetched from our server, not pushed through
// the message channel (a 300 MB PDF would not enjoy that).
function docRef(p) {
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error('Not a file');
  if (st.size > MAX_BYTES) throw new Error('File is larger than 300 MB');
  const id = crypto.randomBytes(9).toString('base64url');
  files.set(id, p);
  if (files.size > 60) files.delete(files.keys().next().value);
  return { name: path.basename(p), path: p, size: st.size, url: `${base}/__file/${id}` };
}

// ---------- window ----------

function show({ skipInbox = false } = {}) {
  if (inbox && !skipInbox && !visible) { const p = inbox; inbox = null; sendOpen(p); }
  cmd({ c: 'show' });
  visible = true;
  send('shown');
}

function hide() { cmd({ c: 'hide' }); visible = false; }

function toggle(state = { visible, focused: visible }) {
  if (state.visible && state.focused) hide();
  else show();
}

function sendOpen(p) {
  lastOpenAt = Date.now();
  if (!rendererReady) { queuedPath = p; return; }
  try { send('open', docRef(p)); } catch (err) { send('error', String(err.message || err)); }
}

// New Claude answer: open it on the next show. If the reader is open right now, don't
// yank the page away; offer it instead (N opens it). Otherwise announce it from the tray.
function queue(p, note) {
  inbox = p;
  debug('queued', path.basename(p), 'visible=' + visible);
  if (visible && rendererReady) return send('inbox', path.basename(p));
  if (!note) return;
  const [title, words] = note.split('\n');
  const key = hotkeys.toggle && hotkeys.toggle !== 'none' ? `press ${hotkeys.toggle.replace('Control', 'Ctrl')}, or ` : '';
  cmd({
    c: 'balloon',
    title: `Claude’s answer is ready: ${title}`.slice(0, 63),
    text: `${Number(words || 0).toLocaleString()} words · ${key}click here to read`,
  });
}

// Claude Code sessions, then recent Codex threads.
// The picker's two lists. Open now: Claude Code sessions that are running and Codex
// threads a Codex is working in (its lock is held). History: the ones that ended.
function sessionList() {
  let list = [];
  try { list = claude.sessionSummaries(); } catch (err) { debug('sessions:', err.message); }
  try {
    const live = new Set(codex.liveCodexThreads());
    list = list.concat(codex.threadSummaries({ days: 30, max: 40 }).filter((x) => live.has(x.sessionId.slice(6))));
  } catch (err) { debug('codex threads:', err.message); }
  return list;
}
function historyList() {
  let list = [];
  try { list = claude.historySummaries(); } catch (err) { debug('history:', err.message); }
  try {
    const live = new Set(codex.liveCodexThreads());
    list = list.concat(codex.threadSummaries({ days: 14, max: 20 }).filter((x) => !live.has(x.sessionId.slice(6))));
  } catch (err) { debug('codex history:', err.message); }
  return list.sort((a, b) => b.at - a.at);
}
function showPicker(choices = null) {
  if (!rendererReady) { pickerPending = choices || true; return; }
  send('picker', choices || sessionList());
  show({ skipInbox: true });
}
// A list from read-focused.js (VS Code's choices), in a file it wrote for us.
function showPickList(file) {
  let o = null;
  try { o = JSON.parse(fs.readFileSync(file, 'utf8')); fs.rmSync(file, { force: true }); } catch { /* gone */ }
  return o && Array.isArray(o.items) ? showPicker({ title: String(o.title || ''), items: o.items }) : showPicker();
}
// Opens one entry (a session, a thread, a VS Code file); returns an error message or null.
async function openEntry(id) {
  const r = await focus.openEntry(String(id));
  if (r.error) return r.error;
  inbox = null;
  sendOpen(r.file);
  return null;
}

// VS Code / Cursor: everything the focused window has open, to choose from. Several
// windows share one process, so the window that has focus is asked which it is.
async function readVSCode(table, name) {
  const mine = focus.records().filter((r) => r.app === 'vscode').sort((a, b) => (b.t || 0) - (a.t || 0));
  const rec = (await focus.choose(mine)).rec || mine[0];
  const ch = rec ? await focus.vscodeChoices(rec, { table }) : null;
  debug('vscode choices', ch ? ch.items.map((x) => `${x.kind}:${x.name}`).join(' | ') : 'none (older extension)');
  if (!ch) { // its extension only reads the open file
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'read-focused.js'), '--from', 'vscode', '--name', name], { stdio: 'ignore', windowsHide: true });
    return child.on('error', (err) => debug('read-focused failed:', err.message));
  }
  if (!ch.items.length) return showPicker();
  if (ch.items.length > 1) return showPicker({ title: ch.app, items: ch.items });
  const err = await openEntry(ch.items[0].sessionId);
  if (err) return cmd({ c: 'balloon', title: ch.app, text: err });
  return show({ skipInbox: true });
}

// ---------- what Ctrl+Alt+C reads ----------
// host.cs took a snapshot of the window you were looking at before showing anything:
// its process, window handle (hwnd), program path (exe) and title. Each kind of app has
// its own way of telling what it shows; when one can tell for sure it opens that,
// otherwise it offers what that window holds, and only then everything (the picker).

// Questions about that window, answered by host.cs (uia.cs): { t, id, ... } comes back.
const hostWaiting = new Map();
function hostAsk(c, args, timeout) {
  return new Promise((resolve) => {
    const id = crypto.randomBytes(6).toString('hex');
    const t = setTimeout(() => { hostWaiting.delete(id); resolve(null); }, timeout);
    hostWaiting.set(id, (m) => { clearTimeout(t); resolve(m); });
    cmd({ c, id, ...args });
  });
}
// The documents in it (web views: name and address), its tabs, and its text.
const windowDocs = (w) => hostAsk('uia', w, 5000).then((m) => (Array.isArray(m?.docs) ? m.docs : []));
const windowTabs = (w) => hostAsk('tabs', w, 1500).then((m) => (Array.isArray(m?.tabs) ? m.tabs : []));
const windowText = (w) => hostAsk('generic', w, 3500);

const norm = (x) => String(x || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function openDoc(file) { inbox = null; sendOpen(file); show({ skipInbox: true }); }
const note = (title, text) => cmd({ c: 'balloon', title, text });
const noBrowser = (what) => note(`Connect your browser to read ${what}`,
  `${what} are read through Glass Reader’s browser extension, signed in to the same account: its Options, then Connect.`);

// Apps that can say what they show: their window's program → [kind, name].
const APPS = {
  chrome: ['browser', 'Chrome'], msedge: ['browser', 'Edge'], brave: ['browser', 'Brave'], chromium: ['browser', 'Chromium'],
  vivaldi: ['browser', 'Vivaldi'], code: ['vscode', 'VS Code'], 'code - insiders': ['vscode', 'VS Code'], cursor: ['vscode', 'Cursor'],
};
const TERMINALS = /^(windowsterminal|openconsole|conhost|cmd|pwsh|powershell|wezterm-gui|alacritty|mintty|tabby|hyper|warp|wsl|bash)$/;

// Which kind of app the window belongs to.
function appOf(table, snap) {
  const prog = (table.name.get(table.fg) || '').toLowerCase();
  const exe = String(snap?.exe || '');
  if (prog === 'chatgpt') return { kind: 'chatgpt', name: 'ChatGPT' };
  // claude.exe is both the Claude desktop app and the Claude Code CLI (in an old-style
  // console window): the app is installed as a package and draws a Chromium window.
  if (prog === 'claude' && (/[\\/](WindowsApps[\\/]Claude_|AnthropicClaude[\\/])/i.test(exe) || /^Chrome_WidgetWin/.test(snap?.cls || ''))) return { kind: 'claude-desktop', name: 'Claude' };
  if (APPS[prog]) return { kind: APPS[prog][0], name: APPS[prog][1] };
  if (TERMINALS.test(prog) || prog === 'claude' || prog === 'codex') return { kind: 'terminal', name: prog === 'windowsterminal' ? 'Windows Terminal' : 'Terminal' };
  return { kind: 'other', name: prog };
}

// A chat read from its website by the connected browser (read-focused.js does the asking).
function readChatInBrowser(flag, id, title) {
  const args = [path.join(ROOT, 'bin', 'read-focused.js'), '--from', 'browser', flag, id || '-', '--title', title || ''];
  const child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
  child.on('error', (err) => debug('read chat failed:', err.message));
}

// The ChatGPT desktop app (ChatGPT.exe; it holds Codex too). A Codex thread is on this
// computer: read it. A ChatGPT chat lives on chatgpt.com: the browser extension reads it
// there (with the browser's sign-in), in a background tab.
async function readChatGPTApp(w) {
  const docs = await windowDocs(w);
  const main = docs.find((d) => /^app:/.test(d.url || '')) || docs[0];
  let target = null;
  try { target = codex.desktopTarget(main?.name || ''); } catch (err) { debug('desktop target:', err.message); }
  debug('chatgpt app', JSON.stringify(main?.name || ''), JSON.stringify(target));
  if (target?.kind === 'codex') {
    const doc = codex.docForThread(target.id);
    return doc ? openDoc(doc.file) : note('Glass Reader', 'That Codex thread has no answer yet.');
  }
  if (target?.kind === 'chatgpt') {
    if (!focus.records().some((r) => r.app === 'browser')) return noBrowser('ChatGPT chats');
    return readChatInBrowser('--chatgpt', target.id, target.title);
  }
  return showPicker();
}

// The Claude desktop app: a Claude Code session in its Code tab is on this computer;
// a chat lives on claude.ai, read there by the browser like ChatGPT's.
async function readClaudeApp(w, table) {
  // Two documents: the app's own shell (file://…app.asar) and the claude.ai page, whose
  // name is "<chat title> - Claude" and address claude.ai/chat/<id> on a chat.
  const docs = await windowDocs(w);
  const page = docs.find((d) => /^https:\/\/claude\.ai\//.test(d.url || '')) || null;
  const title = String(page?.name || '').replace(/\s*[-–—]\s*Claude$/i, '').trim();
  const id = /claude\.ai\/chat\/([0-9a-f-]{36})/i.exec(page?.url || '')?.[1] || '';
  const code = claude.sessionSummaries().filter((s) => s.where === 'Claude desktop app');
  debug('claude app', JSON.stringify(title), page?.url || 'no page', `${code.length} code sessions`);
  const same = title && code.find((s) => norm(s.name) === norm(title));
  if (same) { const doc = claude.docForSession(same.sessionId); if (doc) return openDoc(doc.file); }
  if (id) {
    if (!focus.records().some((r) => r.app === 'browser')) return noBrowser('Claude chats');
    return readChatInBrowser('--claude', id, title);
  }
  if (code.length) return showPicker({ title: 'Claude', items: code });
  return note('Glass Reader', 'Open a chat in Claude first.');
}

// A terminal: the Claude Code session or Codex CLI in its active tab. With several and
// no telling which, the ones in this window to choose from.
async function readTerminal(w, table, name) {
  const f = claude.focusedSessionWin(table);
  debug('terminal', table.fg, JSON.stringify(table.title), f.session?.sessionId || (f.several ? `${f.several} sessions` : 'none'));
  if (f.session) { const doc = claude.docForSession(f.session.sessionId); if (doc) return openDoc(doc.file); }
  const thread = !f.several ? codex.threadForWindow(table) : null;
  debug('codex thread', thread || 'none');
  if (thread) { const doc = codex.docForThread(thread); if (doc) return openDoc(doc.file); }
  if (!f.several) return showPicker();
  // This window's sessions; the selected tab (UI Automation) marks the one you're on.
  const ids = new Set(claude.sessionForPids([table.fg], { table, all: true }).map((s) => s.sessionId));
  const tabs = await windowTabs(w);
  const on = norm(tabs.find((t) => t.selected)?.name || table.title);
  const items = claude.sessionSummaries().filter((s) => ids.has(s.sessionId))
    .map((s) => ({ ...s, active: !!on && (on === norm(s.name) || on.includes(norm(s.name))), open: tabs.some((t) => norm(t.name).includes(norm(s.name))) }));
  const now = items.filter((x) => x.active);
  if (now.length === 1) { const doc = claude.docForSession(now[0].sessionId); if (doc) return openDoc(doc.file); }
  items.sort((a, b) => (b.active - a.active) || (b.open - a.open) || (b.at - a.at));
  return items.length ? showPicker({ title: name, items }) : showPicker();
}

// Any other app: a readable file named in its title, else the text it shows.
async function readOther(w, table, name) {
  const file = /[A-Za-z]:\\[^<>:"|?*\r\n]+?\.(pdf|epub|docx|md|markdown|html?|txt)\b/i.exec(table.title)?.[0];
  if (file && fs.existsSync(file)) return openDoc(file);
  const g = await windowText(w);
  // Chromium/Electron text holds a U+FFFC per embedded object; drop those.
  const text = String(g?.text || '').replace(/\uFFFC/g, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n');
  debug('other app', name, JSON.stringify(table.title), `${text.length} chars`);
  if (text.trim().length >= 40) {
    // The window's title ("notes.txt - Notepad" → "notes.txt"); a document's name is often
    // just its role ("Text editor").
    const title = (table.title || g?.doc?.name || name || 'Window').replace(/\s+[-–—]\s+[^-–—]+$/, '').trim() || 'Window';
    return openDoc(focus.writeDoc({ kind: 'text', title, content: text }));
  }
  return showPicker();
}

// Ctrl+Alt+C.
function readFocused(snap) {
  const table = snap ? claude.winTable(snap) : null;
  if (!table?.fg || table.fg === host?.pid) return showPicker();
  const w = { pid: table.fg, hwnd: snap.hwnd || 0 };
  const app = appOf(table, snap);
  debug('read', app.kind, app.name, JSON.stringify(table.title), snap.exe || '');
  const fallback = (err) => { debug(`${app.kind} failed:`, err?.stack || err); showPicker(); };
  try {
    if (app.kind === 'chatgpt') return void readChatGPTApp(w).catch(fallback);
    if (app.kind === 'claude-desktop') return void readClaudeApp(w, table).catch(fallback);
    if (app.kind === 'browser' || app.kind === 'vscode') {
      const can = (r) => r.app === app.kind && (app.kind !== 'browser' || [app.name, 'the browser'].includes(r.name) || app.name === 'Vivaldi');
      if (!focus.records().some(can)) {
        if (app.kind === 'browser') return note(`Glass Reader isn’t connected in ${app.name}`, 'Right-click its toolbar button, Options, then Connect. No button? Load the extension first (README).');
        return readTerminal(w, table, app.name).catch(fallback); // no editor extension: its terminals' sessions
      }
      if (app.kind === 'vscode') return void readVSCode(table, app.name).catch(fallback);
      // Its own process: reading a page takes a moment, and it talks back over the pipe.
      const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'read-focused.js'), '--from', 'browser', '--name', app.name], { stdio: 'ignore', windowsHide: true });
      return void child.on('error', fallback);
    }
    if (app.kind === 'terminal') return void readTerminal(w, table, app.name).catch(fallback);
    // The desktop and File Explorer: every program runs under explorer.exe, so "sessions
    // in this window" would be all of them. The picker it is.
    if (/^explorer$/i.test(table.name.get(table.fg) || '')) return showPicker();
    // Anything else: a terminal-like window holding a Claude Code session (e.g. a third-party
    // terminal), else whatever the window shows.
    const f = claude.focusedSessionWin(table);
    if (f.session || f.several) return void readTerminal(w, table, app.name).catch(fallback);
    return void readOther(w, table, app.name).catch(fallback);
  } catch (err) { return fallback(err); }
}

let quitting = false;
function quit() {
  if (quitting) return;
  quitting = true;
  cmd({ c: 'quit' });
  setTimeout(() => process.exit(0), 1500).unref();
  host?.once('exit', () => process.exit(0));
  if (!host) process.exit(0);
}

function handleArgs(argv, cwd) {
  const a = parseArgs(argv, cwd);
  debug('args', JSON.stringify(a));
  if (a.action === 'quit') return quit();
  if (a.action === 'capture' && DEBUG) return cmd({ c: 'capture', path: a.capture });
  if (a.action === 'queue' && a.file) return queue(a.file, a.note);
  if (a.action === 'error') {
    if (rendererReady) send('fetching-off');
    return cmd({ c: 'balloon', title: 'Glass Reader', text: String(a.error).slice(0, 250) });
  }
  if (a.action === 'picker') return showPicker();
  if (a.action === 'pick-list') return showPickList(a.list);
  if (a.action === 'fetching') {
    if (rendererReady && Date.now() - lastOpenAt > 5000) send('fetching');
    return show({ skipInbox: true });
  }
  if (a.file) {
    inbox = null; // an explicitly opened file wins over a queued answer
    sendOpen(a.file);
    return a.action === 'background' ? undefined : show();
  }
  if (a.action === 'background') return undefined;
  if (a.action === 'hide') { if (rendererReady) send('fetching-off'); return hide(); }
  if (a.action === 'show') return show();
  return toggle();
}

// ---------- the page's requests ----------

async function onInvoke(ch, args) {
  switch (ch) {
    case 'open-dialog': {
      const id = crypto.randomUUID();
      const p = await new Promise((resolve) => { dialogs.set(id, resolve); cmd({ c: 'dialog', id }); });
      return p ? docRef(p) : null;
    }
    case 'read-path': try { return docRef(String(args[0])); } catch { return null; }
    case 'wallpaper': return wallUrl();
    case 'claude-sessions': return sessionList();
    case 'claude-history': return historyList();
    case 'claude-open':
      try { return await openEntry(args[0]); } catch (err) { return String(err.message || err); }
    default: return null;
  }
}

function onPage(m, dropped = []) {
  if (!m || typeof m !== 'object') return;
  // Where a dropped file lives (host.cs reads it from the File the page sent along).
  if (m.kind === 'file-path') return post({ kind: 'reply', id: m.id, ch: m.kind, result: dropped[0] || null });
  if (m.kind === 'invoke') {
    onInvoke(m.ch, m.args || []).then(
      (result) => post({ kind: 'reply', id: m.id, ch: m.ch, result: result ?? null }),
      () => post({ kind: 'reply', id: m.id, ch: m.ch, result: null }),
    );
    return;
  }
  switch (m.ch) {
    case 'hide': return hide();
    case 'quit': return quit();
    case 'log': return console.log('[renderer]', ...(m.args?.[0] || []));
    case 'open-inbox': if (inbox) { const p = inbox; inbox = null; sendOpen(p); } return;
    case 'persist': // settings and notes, kept as files (bin/shared-store.js)
      try { if (Array.isArray(m.args) && typeof m.args[0] === 'string') shared.save(m.args[0], m.args[1]); }
      catch (err) { console.error('saving', m.args?.[0], 'failed:', err.message); send('error', `Couldn't save to ${shared.DIR}: ${err.message}`); }
      return;
    case 'ready':
      rendererReady = true;
      if (queuedPath) { const p = queuedPath; queuedPath = null; sendOpen(p); }
      if (pickerPending) { const p = pickerPending; pickerPending = false; showPicker(p === true ? null : p); }
      return;
  }
}

// ---------- the window host ----------

function startHost() {
  const args = ['-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA',
    '-File', path.join(__dirname, 'host.ps1'), '-Url', `${base}/renderer/index.html`];
  if (DEBUG) args.push('-DevTools');
  host = spawn('powershell.exe', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  host.stdin.on('error', () => {});
  let buf = '';
  host.stdout.setEncoding('utf8');
  host.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onHost(line);
    }
  });
  let err = '';
  host.stderr.setEncoding('utf8');
  host.stderr.on('data', (d) => { err += d; debug('host stderr:', d.trim()); });
  host.on('exit', (code) => {
    debug('host exited', code);
    if (!quitting) {
      console.error(`Glass Reader's window closed unexpectedly (code ${code}).${err ? '\n' + err.trim().slice(-1500) : ''}`);
      process.exit(1);
    }
  });
}

function onHost(line) {
  let m;
  try { m = JSON.parse(line); } catch { return debug('host says:', line); }
  switch (m.t) {
    case 'msg': return onPage(m.data, m.files);
    case 'backdrop':
      backdrop = m.path;
      backdropCount++;
      return send('wallpaper', wallUrl());
    case 'zoom': return send('toast', `Interface ${m.percent}%${m.percent === 100 ? '' : ' · Ctrl+0 resets'}`);
    case 'state': visible = !!m.visible; return debug('visible', visible);
    case 'ready':
      hostReady = true;
      cmd({ c: 'hotkeys', ...hotkeys });
      return onHostReady?.();
    case 'hotkeys':
      if (m.failed?.length) {
        const msg = `Couldn't set up ${m.failed.join(' and ')}: another app is using ${m.failed.length > 1 ? 'them' : 'it'}. Choose others with scripts\\install-windows.ps1 -ToggleKey … -ReadKey …`;
        console.error(msg);
        cmd({ c: 'balloon', title: 'Glass Reader', text: msg });
      }
      return undefined;
    case 'hotkey':
      debug('hotkey', m.name, 'visible=' + m.visible, 'focused=' + m.focused);
      if (m.name === 'toggle') return toggle(m);
      if (m.name === 'read') return readFocused(m.snap);
      return undefined;
    case 'tray':
      if (m.item === 'show' || m.item === 'balloon') return show();
      if (m.item === 'open') { show(); return send('request-open'); }
      if (m.item === 'quit') return quit();
      return undefined;
    case 'dialog': { const r = dialogs.get(m.id); dialogs.delete(m.id); return r?.(m.path || null); }
    case 'uia': case 'tabs': case 'generic': { const r = hostWaiting.get(m.id); hostWaiting.delete(m.id); return r?.(m); }
    case 'error':
      console.error(m.message);
      return process.exit(1);
    default: return undefined;
  }
}
let onHostReady = null;

// ---------- the local server ----------

// What the see-through backgrounds show: the screen behind, else the desktop's picture.
const wallUrl = () => (backdrop || wallpaper ? `${base}/__wallpaper?n=${backdropCount}` : null);

function findWallpaper() {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Control Panel\\Desktop', '/v', 'WallPaper'], { encoding: 'utf8', windowsHide: true });
    const p = (out.match(/WallPaper\s+REG_\w+\s+(.+)/i)?.[1] || '').trim();
    if (/\.(png|jpe?g|webp|bmp)$/i.test(p) && fs.existsSync(p)) return p;
  } catch { /* no value */ }
  // Slideshows and Spotlight leave the value empty; Windows keeps a copy of what's shown.
  const t = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper');
  return fs.existsSync(t) ? t : null;
}

function serveFile(res, p, type) {
  fs.stat(p, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'content-type': type || MIME[path.extname(p).toLowerCase()] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': 'no-store',
    });
    fs.createReadStream(p).pipe(res);
  });
}

function onRequest(req, res) {
  const u = new URL(req.url, 'http://x');
  const prefix = `/${token}/`;
  if (req.method !== 'GET' || !u.pathname.startsWith(prefix)) { res.writeHead(404); return res.end(); }
  const rest = decodeURIComponent(u.pathname.slice(prefix.length));
  if (rest === '__shared') { // read by bridge.js before the page starts
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ dir: shared.DIR, values: shared.loadAll() }));
  }
  if (rest === '__wallpaper') {
    const p = backdrop || wallpaper;
    return p ? serveFile(res, p, path.extname(p) ? undefined : 'image/jpeg') : res.writeHead(404).end();
  }
  if (rest.startsWith('__file/')) { const p = files.get(rest.slice(7)); return p ? serveFile(res, p, 'application/octet-stream') : res.writeHead(404).end(); }
  if (rest === '__img') {
    // Images referenced by an open document (./diagram.png in Markdown). Images only.
    const p = u.searchParams.get('p') || '';
    return /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(p) ? serveFile(res, path.resolve(p)) : res.writeHead(403).end();
  }
  const p = path.normalize(path.join(ROOT, rest));
  if (!p.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end(); }
  return serveFile(res, p);
}

// ---------- start ----------

function forward(argv) {
  return new Promise((resolve) => {
    const c = net.createConnection(claude.IPC_PATH);
    const t = setTimeout(() => { c.destroy(); resolve(false); }, 1500);
    let buf = '';
    c.on('connect', () => c.write(JSON.stringify({ argv, cwd: process.cwd() }) + '\n'));
    c.on('data', (d) => { buf += d; if (buf.includes('\n')) { clearTimeout(t); c.destroy(); resolve(buf.startsWith('ok')); } });
    c.on('error', () => { clearTimeout(t); resolve(false); });
  });
}

async function main() {
  if (process.platform !== 'win32') { console.error('windows/reader.js is for Windows; use  npm start  elsewhere.'); process.exit(1); }
  const argv = process.argv.slice(2);
  // Already running? Hand the arguments over (like a second Electron instance would).
  if (await forward(argv)) process.exit(0);
  if (argv.includes('--quit')) process.exit(0);

  const pipe = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      try {
        const { argv: av, cwd } = JSON.parse(buf);
        if (Array.isArray(av) && av.every((x) => typeof x === 'string')) handleArgs(av, typeof cwd === 'string' ? cwd : ROOT);
        c.end('ok\n');
      } catch { c.end('bad\n'); }
    });
    c.on('error', () => {});
  });
  await new Promise((resolve) => {
    pipe.once('error', async () => { // lost a race with another start: hand over to that one
      process.exit((await forward(argv)) ? 0 : 1);
    });
    pipe.listen(claude.IPC_PATH, resolve);
  });

  // The page keeps your settings, reading positions and notes in localStorage, which
  // belongs to the page's origin, port included. So the port is the same every time: one
  // picked from your user name, or the next free one after it.
  const server = http.createServer(onRequest);
  const home = 41000 + (crypto.createHash('sha1').update(os.userInfo().username || 'user').digest().readUInt16BE(0) % 4000);
  for (let port = home, tries = 0; ; port++, tries++) {
    const ok = await new Promise((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(tries < 25 ? port : 0, '127.0.0.1', () => resolve(true));
    });
    if (ok) break;
    if (tries >= 25) throw new Error("Couldn't open a local port for the reader");
  }
  base = `http://127.0.0.1:${server.address().port}/${token}`;
  wallpaper = findWallpaper();
  debug('serving', base.replace(token, '…'), 'wallpaper', wallpaper);

  const a = parseArgs(argv);
  if (a.toggleKey) hotkeys.toggle = a.toggleKey;
  if (a.readKey) hotkeys.read = a.readKey;
  onHostReady = () => {
    if (a.action === 'queue') queue(a.file, a.note);
    else if (a.file) sendOpen(a.file);
    if (a.action === 'picker') showPicker();
    else if (a.action === 'pick-list') showPickList(a.list);
    else if (!['background', 'queue'].includes(a.action)) show();
  };
  startHost();
}

// Started detached by claude-read or the hook, whose pipes close when they exit.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
main().catch((err) => { console.error(err); process.exit(1); });
