#!/usr/bin/env node
'use strict';
// Opens a Claude Code conversation in Glass Reader: the whole session as one document,
// scrolled to the latest answer, with earlier prompts and answers above it.
//
//   claude-to-reader.js --hook          Claude Code "Stop" hook (JSON on stdin). Long answers
//                                       are queued in the reader and announced with a notification.
//   claude-to-reader.js --last          Open the session this runs in (`! claude-read`, which
//                                       Claude Code tags with CLAUDE_CODE_SESSION_ID).
//         --pid 123,456                 …or the session owning one of these processes
//                                       (the kitty shortcut passes the focused tab's processes).
//         --session ID                  …or the session with this id.
//         --transcript F                …or a specific transcript file.
//         --print                       write the document and print its path; don't open it.
//   claude-to-reader.js --pick          Show the session picker in the reader.
//
// With --last, if no session can be identified the picker opens instead of guessing.
//
// Env: GR_CLAUDE_MIN_WORDS  answers shorter than this are ignored by the hook (default 250)
//      GR_CLAUDE_NOTIFY=0   no desktop notification
//
// Also loaded by the reader's main process (main.js, or windows/reader.js on Windows) for the session picker.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const HOME = os.homedir();
const IS_WIN = process.platform === 'win32';
const LAUNCHER = path.join(__dirname, 'glass-reader');
// On Windows the reader is windows/reader.js (Node + WebView2), not Electron: see that file.
const WIN_READER = path.join(__dirname, '..', 'windows', 'reader.js');
// Where the running reader listens: a Unix socket, or on Windows a named pipe (yours only).
const IPC_PATH = IS_WIN
  ? `\\\\.\\pipe\\glass-reader-${(os.userInfo().username || 'user').replace(/[^\w.-]/g, '_')}`
  : path.join(HOME, '.cache', 'glass-reader', 'reader.sock');
const OUT_DIR = path.join(HOME, '.cache', 'glass-reader', 'claude');
const SESSIONS_DIR = path.join(HOME, '.claude', 'sessions');
const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const KEEP = 40;
const MAX_TURNS = 150;
const MIN_WORDS = Number(process.env.GR_CLAUDE_MIN_WORDS || 250);

// ---------- transcript ----------

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial line */ }
  }
  return out;
}
const readEntries = (file) => parseLines(fs.readFileSync(file, 'utf8'));

// The last `bytes` of a transcript: enough for recent turns without reading a huge file.
function tailEntries(file, bytes = 3 * 1024 * 1024) {
  const size = fs.statSync(file).size;
  if (size <= bytes) return readEntries(file);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(bytes);
  fs.readSync(fd, buf, 0, bytes, size - bytes);
  fs.closeSync(fd);
  const text = buf.toString('utf8');
  return parseLines(text.slice(text.indexOf('\n') + 1)); // drop the cut first line
}

const contentText = (c) => typeof c === 'string' ? c
  : Array.isArray(c) && !c.some((b) => b.type === 'tool_result') ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';

// Wrappers Claude Code puts around what you type: pasted text keeps its contents,
// editor context and reminders go.
const cleanPrompt = (t) => t
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  .replace(/<(ide_[a-z_]+)>[\s\S]*?<\/\1>/g, '')
  .replace(/<pasted_content[^>]*>\n?([\s\S]*?)\n?<\/pasted_content[^>]*>/g, '$1')
  .trim();

// Something that woke Claude without you typing: a subagent's report or a finished
// background task. Returns a short label, or null.
function notificationLabel(t) {
  if (/<task-notification>/.test(t)) {
    const s = t.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim();
    return s || 'A background task finished';
  }
  if (/<agent-message\b/.test(t)) {
    // The report itself, minus the harness's frame: its first line says what it is about.
    const report = t.split(/The report follows:\s*\n/)[1] || t.replace(/^[\s\S]*?<agent-message[^>]*>\s*/, '');
    const first = firstLine(report.replace(/<\/agent-message>[\s\S]*$/, ''), 90);
    return '\u2063' + (first ? `Report: ${first}` : /Subagent hand-back/.test(t) ? 'A subagent reported back' : 'Another session sent a message');
  }
  return null;
}

// What a user entry is: { kind: 'user', text } for a prompt you typed (slash commands
// included, as "/name args"), { kind: 'auto', text } for a notification, or null for
// tool results, shell input, local-command echoes and other plumbing.
function userInput(e, prev) {
  if (e.type !== 'user' || e.isSidechain) return null;
  const c = e.message?.content;
  const t = contentText(c) || (Array.isArray(c) && c.some((b) => b.type === 'image') ? ' ' : '');
  if (!t) return null;
  const note = notificationLabel(t);
  if (note) return { kind: 'auto', text: note };
  if (e.isMeta) return null; // a skill's expanded instructions, caveats
  const cmd = t.match(/<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/);
  if (cmd) {
    // Local commands (/login, /model…) are preceded by a caveat and never reach Claude.
    if (/<local-command-caveat>/.test(contentText(prev?.message?.content))) return null;
    const args = (t.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] || '').trim();
    return { kind: 'user', text: `/${cmd[1]}${args ? ' ' + args : ''}` };
  }
  // `! command` typed into Claude Code: Claude sees it and often answers it.
  const bash = t.match(/^\s*<bash-input>([\s\S]*?)<\/bash-input>/);
  if (bash) return bash[1].trim() ? { kind: 'user', text: '! ' + bash[1].trim() } : null;
  const text = cleanPrompt(t);
  if (/^\s*<(bash-|local-command|user-memory)/.test(text) || /^\s*\[Request interrupted/.test(text)) return null;
  if (text) return { kind: 'user', text };
  // A pasted screenshot with nothing typed is still a prompt.
  return Array.isArray(c) && c.some((b) => b.type === 'image') ? { kind: 'user', text: '[Image]' } : null;
}

const STOPS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);

// The conversation as answers, oldest first. An answer is what Claude said when it
// stopped: the text after its last tool call (earlier text in a turn is "let me look
// at…" narration). Each stop is its own answer, so the updates a long-running session
// posts after each subagent or background task report are all kept, not just the last.
//
//   { prompt, extra, trigger, text, ts }
//   prompt   what you typed to start it ('' if a notification started it)
//   extra    messages you sent while Claude was already working
//   trigger  for answers you didn't prompt: what woke Claude
//
// Turns without an answer (still running, or interrupted) are left out.
function turns(entries) {
  const out = [];
  let cur = null, prev = null;
  const open = (ts) => (cur = { prompt: '', extra: [], triggers: [], trailing: [], all: [], ts });
  // Back into the turn that just ended: a cut-off answer Claude Code asks Claude to
  // resume, or an error notice about it, is part of that answer, not a new one.
  const reopen = (ts) => {
    if (!prev) return open(ts);
    if (prev.pushed) out.pop();
    cur = prev; prev = null;
    return cur;
  };
  const close = () => {
    if (!cur) return;
    prev = cur;
    const text = (cur.trailing.length ? cur.trailing : cur.all).join('\n\n').trim();
    if (text) {
      const extra = cur.extra.filter((x) => x !== cur.prompt);
      const prompt = cur.prompt || extra.shift() || '';
      // A finished task's summary names the agent; prefer it over its report's first line
      // (marked with an invisible U+2063 by notificationLabel).
      const named = cur.triggers.filter((x) => !x.startsWith('\u2063'));
      const trig = [...new Set(named.length ? named : cur.triggers.map((x) => x.slice(1)))];
      cur.pushed = true;
      out.push({ prompt, extra, trigger: prompt ? '' : !trig.length ? 'Claude continued' : trig[0] + (trig.length > 1 ? ` (+${trig.length - 1} more)` : ''), text, ts: cur.ts });
    }
    cur = null;
  };

  // Claude Code writes each block of a message (thinking, text, tool call) as its own
  // entry, all stamped with the message's stop reason. A stop counts once the message's
  // last entry is in, and only if no entry of it called a tool.
  const lastOf = new Map(), usesTool = new Set();
  entries.forEach((e, i) => {
    const id = e.type === 'assistant' && !e.isSidechain && e.message?.id;
    if (!id) return;
    lastOf.set(id, i);
    if (Array.isArray(e.message.content) && e.message.content.some((b) => b.type === 'tool_use')) usesTool.add(id);
  });

  entries.forEach((e, i) => {
    if (e.isSidechain) return;
    if (e.type === 'user') {
      if (e.isMeta && /^\s*Your response above was cut off/.test(contentText(e.message?.content))) { if (!cur) reopen(e.timestamp); return; }
      const u = userInput(e, entries[i - 1]);
      if (!u) return;
      if (u.kind === 'user') { close(); open(e.timestamp).prompt = u.text; }
      else (cur || open(e.timestamp)).triggers.push(u.text);
    } else if (e.type === 'attachment' && e.attachment?.type === 'queued_command') {
      // Typed while Claude was busy: it reads it mid-turn, so it belongs to this turn.
      const a = e.attachment, p = typeof a.prompt === 'string' ? a.prompt : contentText(a.prompt);
      if (!p?.trim()) return;
      const note = notificationLabel(p);
      if (note) (cur || open(e.timestamp)).triggers.push(note);
      else if (a.origin?.kind === 'human' || a.commandMode === 'prompt') (cur || open(e.timestamp)).extra.push(cleanPrompt(p));
    } else if (e.type === 'assistant') {
      const c = e.message?.content;
      if (!Array.isArray(c)) return;
      const synthetic = e.message?.model === '<synthetic>'; // usage limits, API errors
      if (!cur) (synthetic ? reopen : open)(e.timestamp);
      for (const b of c) {
        if (b.type === 'tool_use') cur.trailing = [];
        else if (b.type === 'text' && b.text.trim()) {
          const t = synthetic ? `*${b.text.trim()}*` : b.text;
          cur.trailing.push(t); cur.all.push(t);
        }
      }
      const id = e.message?.id;
      const last = !id || lastOf.get(id) === i;
      if (last && STOPS.has(e.message?.stop_reason) && !(id ? usesTool.has(id) : c.some((b) => b.type === 'tool_use'))) close();
    } else if (e.type === 'system' && e.subtype === 'turn_duration') close();
  });
  close();
  return out;
}

// ---------- what has been read already ----------
// The reader keeps this module loaded, and Ctrl+Alt+C has to decide at once. So a
// transcript is read once and after that only what was appended to it (Claude Code only
// ever appends), and a folder is listed again only when it changes.

const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };

// Bytes [from, to) of a file.
function readRange(file, from, to) {
  const buf = Buffer.alloc(Math.max(0, to - from));
  const fd = fs.openSync(file, 'r');
  try {
    for (let n = 0; n < buf.length;) {
      const got = fs.readSync(fd, buf, n, buf.length - n, from + n);
      if (!got) return buf.subarray(0, n);
      n += got;
    }
  } finally { fs.closeSync(fd); }
  return buf;
}

// A file that only grows, kept parsed: { size, mtimeMs, offset, items, ...extra }.
// parse(entry) turns each JSON line into what is kept (null: nothing); onText(text, c)
// sees the raw text of each new chunk. A file that shrank or was rewritten is read again.
function growingFile(cache, file, { parse, onText, init, limit = 40 }) {
  const st = statOf(file);
  if (!st || !st.isFile()) { cache.delete(file); return null; }
  let c = cache.get(file);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) { cache.delete(file); cache.set(file, c); return c; }
  // Appended to, not rewritten: what we read up to still ends a line.
  if (c && (st.size < c.offset || (c.offset && readRange(file, c.offset - 1, c.offset)[0] !== 0x0a))) c = null;
  if (!c) c = { offset: 0, items: [], tail: [], ...init() };
  const buf = readRange(file, c.offset, st.size);
  const end = buf.lastIndexOf(0x0a) + 1; // the last line may still be being written
  const add = (text, into) => {
    if (onText) onText(text, c);
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e; try { e = JSON.parse(line); } catch { continue; } // partial line
      const x = parse(e, c);
      if (x) into.push(x);
    }
  };
  if (end) add(buf.toString('utf8', 0, end), c.items);
  c.offset += end;
  // A complete last line without its newline yet: counted, but read again next time.
  c.tail = [];
  if (end < buf.length) {
    try { const x = parse(JSON.parse(buf.toString('utf8', end)), {}); if (x) c.tail.push(x); } catch { /* still being written */ }
  }
  c.size = st.size; c.mtimeMs = st.mtimeMs; c.derived = null;
  cache.delete(file); cache.set(file, c);
  while (cache.size > limit) cache.delete(cache.keys().next().value);
  return c;
}
const allItems = (c) => (c.tail.length ? c.items.concat(c.tail) : c.items);

// What turns() needs of an entry, without tool inputs and outputs (most of a transcript).
// Every entry keeps a place, since userInput() looks at the one before.
const slimBlock = (b) => (b && typeof b === 'object' ? (b.type === 'text' ? { type: 'text', text: b.text } : { type: b.type }) : b);
const slimContent = (x) => (Array.isArray(x) ? x.map(slimBlock) : x);
function slimEntry(e) {
  const o = { type: e.type };
  if (e.timestamp) o.timestamp = e.timestamp;
  if (e.isSidechain) o.isSidechain = true;
  if (e.isMeta) o.isMeta = true;
  if (e.subtype) o.subtype = e.subtype;
  if (e.attachment) {
    const a = e.attachment;
    o.attachment = a.type === 'queued_command' ? { type: a.type, prompt: slimContent(a.prompt), origin: a.origin, commandMode: a.commandMode } : { type: a.type };
  }
  if (e.message && (e.type === 'user' || e.type === 'assistant')) {
    const m = e.message;
    o.message = { id: m.id, model: m.model, stop_reason: m.stop_reason, content: slimContent(m.content) };
  }
  return o;
}

// A transcript, parsed: { items (slim entries), custom, ai, cwd }.
const transcriptCache = new Map();
const lastQuoted = (text, key) => {
  const re = new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`, 'g');
  let m, v = null;
  while ((m = re.exec(text))) v = m[1];
  if (v === null) return null;
  try { return JSON.parse(v).trim(); } catch { return null; }
};
function transcriptState(file) {
  try {
    return growingFile(transcriptCache, file, {
      init: () => ({ custom: '', ai: '', cwd: '', entry: '' }),
      parse: (e, c) => { if (!e.isSidechain) { if (e.cwd) c.cwd = e.cwd; if (e.entrypoint) c.entry = e.entrypoint; } return slimEntry(e); },
      // Titles are read from the raw text (renames are appended: the last one counts).
      onText: (text, c) => {
        const custom = text.includes('"customTitle"') ? lastQuoted(text, 'customTitle') : null;
        const ai = text.includes('"aiTitle"') ? lastQuoted(text, 'aiTitle') : null;
        if (custom !== null) c.custom = custom;
        if (ai !== null) c.ai = ai;
      },
    });
  } catch { return null; }
}
// The transcript's answers (turns()), worked out once per change.
function transcriptTurns(c) {
  if (!c.derived) c.derived = turns(allItems(c));
  return c.derived;
}

// The session's title as Claude Code shows it: one you set (/rename), else the one
// it generated ("Fix flaky login tests").
function transcriptTitle(file) {
  const c = transcriptState(file);
  return c ? { custom: c.custom, ai: c.ai } : { custom: '', ai: '' };
}

// Name to show: your own title, then a session name you chose, then the generated title,
// then Claude Code's derived name ("myapp-main-78").
function displayName(file, s) {
  const t = transcriptTitle(file);
  const ownName = s?.name && s.nameSource && s.nameSource !== 'derived' ? s.name : '';
  return t.custom || ownName || t.ai || s?.name || '';
}

// Every transcript: Map session id → path. Each project folder is listed again only
// when it changed (a file added or removed), and everything every 30 s regardless.
const projectDirs = new Map(); // folder → { mtimeMs, ids: [] }
let projectsAt = 0, projectsIndex = null;
function transcriptIndex() {
  let changed = !projectsIndex || Date.now() - projectsAt > 30000;
  if (changed) projectDirs.clear();
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return new Map(); }
  const seen = new Set();
  for (const d of dirs) {
    const dir = path.join(PROJECTS_DIR, d.name);
    seen.add(dir);
    const st = statOf(dir);
    const c = projectDirs.get(dir);
    if (c && st && c.mtimeMs === st.mtimeMs) continue;
    let ids = [];
    // Subagent transcripts live in subfolders.
    try { ids = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)); } catch { /* gone */ }
    projectDirs.set(dir, { mtimeMs: st?.mtimeMs || 0, ids });
    changed = true;
  }
  for (const dir of projectDirs.keys()) if (!seen.has(dir)) { projectDirs.delete(dir); changed = true; }
  if (changed) {
    projectsIndex = new Map();
    for (const [dir, c] of projectDirs) for (const id of c.ids) projectsIndex.set(id, path.join(dir, id + '.jsonl'));
    projectsAt = Date.now();
  }
  return projectsIndex;
}

function transcripts() {
  return [...transcriptIndex()].map(([id, p]) => ({ p, id, m: statOf(p)?.mtimeMs || 0 }));
}

function transcriptFor(sessionId, cwd) {
  if (!sessionId) return null;
  if (cwd) {
    const p = path.join(PROJECTS_DIR, cwd.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
    if (fs.existsSync(p)) return p;
  }
  const p = transcriptIndex().get(sessionId);
  return p && fs.existsSync(p) ? p : null;
}

// ---------- live sessions ----------
// Claude Code keeps ~/.claude/sessions/<pid>.json for every running session
// (session id, folder, name, busy/idle). That maps a process to its conversation.

const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

// ---------- processes ----------
// Linux reads /proc. Windows has no /proc: windows/procs.ps1 lists every process (pid,
// parent, name, start time) and which one owns the focused window. Its start time is
// the same FILETIME Claude Code writes as "procStart".

// A Windows process table: { fg, ppid: Map, name: Map, start: Map }.
function winTable(json) {
  // locks (optional): Codex thread id → the pid holding its writer lock, if procs.cs reports it.
  const t = { fg: 0, title: '', ppid: new Map(), name: new Map(), start: new Map(), locks: null };
  try {
    const o = typeof json === 'string' ? JSON.parse(json) : json;
    t.fg = o.fg || 0;
    t.title = String(o.title || '');
    for (const [pid, ppid, name, start] of o.procs || []) {
      t.ppid.set(pid, ppid); t.name.set(pid, String(name).replace(/\.exe$/i, '')); if (start && start !== '0') t.start.set(pid, String(start));
    }
    if (o.locks && typeof o.locks === 'object') {
      t.locks = new Map();
      for (const [id, pid] of Array.isArray(o.locks) ? o.locks : Object.entries(o.locks)) if (pid > 0) t.locks.set(String(id).toLowerCase(), Number(pid));
    }
  } catch { /* empty table */ }
  return t;
}
// One-off snapshot (PowerShell takes a couple of seconds to start; the reader keeps one running).
function winSnapshot() {
  try {
    return winTable(execFileSync('powershell.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(__dirname, '..', 'windows', 'procs.ps1')], { encoding: 'utf8', windowsHide: true, timeout: 15000 }));
  } catch { return winTable('{}'); }
}

// Field 22 of /proc/<pid>/stat (start time), to tell a live session from a reused pid.
// On Windows: the start time from a process table if there is one, else just "alive".
function procStart(pid, table) {
  if (IS_WIN) {
    if (table) return table.start.get(pid) || (table.ppid.has(pid) ? 'alive' : null);
    try { process.kill(pid, 0); return 'alive'; } catch (e) { return e.code === 'EPERM' ? 'alive' : null; }
  }
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return s.slice(s.lastIndexOf(')') + 2).split(' ')[19];
  } catch { return null; }
}

function liveSessions(table) {
  let files = [];
  try { files = fs.readdirSync(SESSIONS_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch { return []; }
  const out = [];
  for (const f of files) {
    const s = readJSON(path.join(SESSIONS_DIR, f));
    if (!s?.sessionId || !s.pid) continue;
    const started = procStart(s.pid, table);
    if (!started || (s.procStart && started !== 'alive' && String(s.procStart) !== started)) continue;
    out.push(s);
  }
  return out;
}

function parentMap(table) {
  if (IS_WIN) return (table || winSnapshot()).ppid;
  const ppid = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const s = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      ppid.set(+d, +s.slice(s.lastIndexOf(')') + 2).split(' ')[1]);
    } catch { /* exited */ }
  }
  return ppid;
}

// The session owning one of `pids`: the process itself, something it started
// (a shell's child), or something that started it (a tool command run by Claude).
//
// With { all: true } it returns every session found below `pids` instead (Windows
// Terminal runs all its tabs under one process, so the focused window can hold several).
function sessionForPids(pids, { table, all = false } = {}) {
  if (IS_WIN && !table) table = winSnapshot();
  const live = new Map(liveSessions(table).map((s) => [s.pid, s]));
  const one = (s) => (all ? [s] : s);
  if (!live.size || !pids.length) return all ? [] : null;
  for (const p of pids) if (live.has(p)) return one(live.get(p));
  const ppid = parentMap(table);
  const comm = IS_WIN ? (pid) => (table.name.get(pid) || '').toLowerCase()
    : (pid) => { try { return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch { return ''; } };
  const TERMINAL = /^(kitty|gnome-terminal|alacritty|wezterm|foot|konsole|code|cursor|windowsterminal|openconsole|conhost|explorer)/;
  for (const p of pids) { // ancestors, up to the terminal itself
    for (let q = ppid.get(p), n = 0; q > (IS_WIN ? 4 : 1) && n < 30; q = ppid.get(q), n++) {
      if (live.has(q)) return one(live.get(q));
      if (TERMINAL.test(comm(q))) break;
    }
  }
  const kids = new Map();
  for (const [c, p] of ppid) { if (c === p) continue; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(c); }
  const queue = [...pids], found = [], seen = new Set();
  for (let n = 0; queue.length && n < 5000; n++) { // descendants, nearest first
    const p = queue.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    if (live.has(p)) { if (!all) return live.get(p); found.push(live.get(p)); continue; }
    queue.push(...(kids.get(p) || []));
  }
  return all ? found : null;
}

// Windows: the Claude Code session in the focused window. Returns { session } when it
// can tell, { several: n } when it can't, or {} when there is none.
//
// Windows Terminal runs every tab under one process, so a window can hold several
// sessions. The window's title is the active tab's, and Claude Code titles its tab
// with the session's name ("✳ Fix flaky login tests"), which picks the right one.
function focusedSessionWin(table = winSnapshot()) {
  if (!table.fg) return {};
  const found = sessionForPids([table.fg], { table, all: true });
  const byId = new Map(found.map((s) => [s.sessionId, s]));
  if (byId.size === 1) return { session: found[0] };
  if (!byId.size) return {};
  const norm = (x) => x.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const title = norm(table.title);
  if (title) {
    const named = [...byId.values()].map((s) => {
      const t = transcriptFor(s.sessionId, s.cwd);
      return { s, name: norm((t && displayName(t, s)) || s.name || '') };
    }).filter((x) => x.name);
    const exact = named.filter((x) => x.name === title);
    const loose = exact.length ? exact : named.filter((x) => title.includes(x.name));
    if (loose.length === 1) return { session: loose[0].s };
  }
  return { several: byId.size };
}

const wordCount = (s) => (s.match(/\S+/g) || []).length;
const WHERE = { cli: 'Terminal', 'claude-desktop': 'Claude desktop app', 'claude-vscode': 'VS Code', vscode: 'VS Code' };

// Running sessions for the picker, most recently answered first.
function sessionSummaries() {
  const out = [];
  // A resumed conversation can be open in two processes; list it once.
  const byId = new Map();
  for (const s of liveSessions()) {
    const o = byId.get(s.sessionId);
    if (!o || (s.updatedAt || 0) > (o.updatedAt || 0)) byId.set(s.sessionId, s);
  }
  for (const s of byId.values()) {
    const transcript = transcriptFor(s.sessionId, s.cwd);
    if (!transcript) continue;
    let last = null, count = 0, at = 0;
    try {
      const c = transcriptState(transcript);
      const t = c ? transcriptTurns(c) : [];
      count = t.length;
      last = t[t.length - 1] || null;
      at = Date.parse(last?.ts || '') || c?.mtimeMs || 0;
    } catch { /* unreadable */ }
    out.push({
      sessionId: s.sessionId,
      name: displayName(transcript, s) || (s.cwd ? path.basename(s.cwd) : 'Claude session'),
      project: s.cwd ? path.basename(s.cwd) : '',
      // The picker labels each entry with what it is and where it runs.
      kind: 'claude',
      where: WHERE[s.entrypoint] || (s.entrypoint ? s.entrypoint.replace(/^claude-/, '') : 'Terminal'),
      status: s.status || '',
      at,
      prompt: last ? firstLine(last.prompt || last.trigger, 110) : '',
      words: last ? wordCount(last.text) : 0,
      answers: count,
    });
  }
  return out.sort((a, b) => (b.words > 0) - (a.words > 0) || b.at - a.at);
}

// Sessions that ended, for the picker's History: the newest transcripts of the last
// `days` days that no running session has open.
function historySummaries({ days = 14, max = 20 } = {}) {
  const live = new Set(liveSessions().map((s) => s.sessionId));
  const since = Date.now() - days * 864e5;
  const out = [];
  for (const t of transcripts().filter((x) => x.m >= since && !live.has(x.id)).sort((a, b) => b.m - a.m)) {
    if (out.length >= max) break;
    const c = transcriptState(t.p);
    if (!c) continue;
    let all = [];
    try { all = transcriptTurns(c); } catch { continue; }
    const last = all[all.length - 1];
    if (!last) continue;
    out.push({
      sessionId: t.id,
      name: displayName(t.p, null) || (c.cwd ? path.basename(c.cwd) : 'Claude session'),
      project: c.cwd ? path.basename(c.cwd) : '',
      kind: 'claude',
      where: WHERE[c.entry] || (c.entry ? c.entry.replace(/^claude-/, '') : 'Terminal'),
      status: '',
      at: Date.parse(last.ts || '') || t.m,
      prompt: firstLine(last.prompt || last.trigger || '', 110),
      words: wordCount(last.text),
      answers: all.length,
    });
  }
  return out;
}

// ---------- the document ----------

function firstLine(s, max) {
  const l = (s.replace(/<!--[\s\S]*?-->/g, '').split('\n').find((x) => x.trim()) || '').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim();
  return l.length > max ? l.slice(0, max - 1).trimEnd() + '…' : l;
}
const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Answer headings move down two levels so the prompts stay the top-level structure.
function demoteHeadings(md, by = 2) {
  let fence = null;
  return md.split('\n').map((l) => {
    const f = l.match(/^\s*(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      return l;
    }
    if (fence) return l;
    const m = l.match(/^(#{1,6})(\s)/);
    return m ? '#'.repeat(Math.min(6, m[1].length + by)) + l.slice(m[1].length) : l;
  }).join('\n');
}

const quote = (s) => s.split('\n').map((l) => '> ' + l.replace(/^(\s*)#/, '$1\\#')).join('\n');

function buildMarkdown(all, { name, cwd, agent = 'Claude' }) {
  const list = all.slice(-MAX_TURNS);
  const project = cwd ? path.basename(cwd) : '';
  const title = name || firstLine(list[0]?.prompt || '', 80) || `${agent} conversation`;
  const time = (ts) => { const d = new Date(ts); return isNaN(d) ? '' : d.toTimeString().slice(0, 5); };
  const parts = [
    `# ${title}`,
    `*${agent}${project ? ` · ${project}` : ''} · ${all.length} answer${all.length === 1 ? '' : 's'}${all.length > list.length ? ` (last ${list.length} shown)` : ''}*`,
  ];
  const clip = (p) => p.length > 1500 ? p.slice(0, 1500) + ' …' : p;
  list.forEach((t, i) => {
    const auto = !t.prompt;
    const head = firstLine(t.prompt || t.trigger || '', 120) || `${agent}’s answer`;
    const meta = [time(t.ts), `${wordCount(t.text).toLocaleString()} words`].filter(Boolean).join(' · ');
    parts.push(i ? '---' : '');
    // Raw HTML heading: the id lets the reader find each prompt (and open at the last).
    // "-auto" marks an answer nobody prompted (the reader labels it "Update", not "You").
    parts.push(`<h2 id="gr-turn-${i + 1}${auto ? '-auto' : ''}">${escHtml(head)}</h2>`);
    const prompt = (t.prompt || '').replace(/<!--[\s\S]*?-->/g, '').trim();
    if (prompt.replace(/\s+/g, ' ').length > head.length + 2) parts.push(quote(clip(prompt)));
    for (const x of t.extra || []) parts.push(`*You added, while ${agent} was working:*`, quote(clip(x)));
    parts.push(`*${meta}*`, demoteHeadings(t.text));
  });
  return parts.filter((p) => p !== '').join('\n\n') + '\n';
}

// Writes the session's document; returns its path, or null if there is nothing to read.
// One file per session, so reopening a session replaces its document.
function writeSessionDoc({ transcript, sessionId, name, cwd, session }) {
  const c = transcriptState(transcript);
  if (!c) return null;
  const all = transcriptTurns(c);
  if (!all.length) return null;
  cwd = cwd || c.cwd;
  name = displayName(transcript, session || (name ? { name } : null)) || name;
  sessionId = sessionId || path.basename(transcript, '.jsonl');
  const file = path.join(OUT_DIR, `session-${sessionId}.md`);
  // Nothing new since the last time: the document is already written.
  const key = [c.size, c.mtimeMs, name, cwd].join('\n');
  if (c.doc?.key === key && c.doc.file === file && fs.existsSync(file)) return { file, last: all[all.length - 1] };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(file, buildMarkdown(all, { name, cwd }));
  c.doc = { key, file };
  pruneCache();
  return { file, last: all[all.length - 1] };
}

function pruneCache() {
  try {
    const files = fs.readdirSync(OUT_DIR).filter((f) => f.endsWith('.md'))
      .map((f) => ({ f, m: fs.statSync(path.join(OUT_DIR, f)).mtimeMs })).sort((a, b) => b.m - a.m);
    for (const { f } of files.slice(KEEP)) fs.unlinkSync(path.join(OUT_DIR, f));
  } catch { /* ignore */ }
}

// Document for a running (or recent) session by id, for the picker.
function docForSession(sessionId) {
  const s = liveSessions().find((x) => x.sessionId === sessionId);
  const transcript = transcriptFor(sessionId, s?.cwd);
  if (!transcript) return null;
  return writeSessionDoc({ transcript, sessionId, name: s?.name, cwd: s?.cwd, session: s });
}

// ---------- launching ----------

// Start the reader and wait briefly to see whether it worked. A second launch hands
// the request to the running reader and exits 0 almost at once; a first launch keeps
// running (it *is* the reader), so still running after a few seconds means it started.
function launch(argv) {
  return viaSocket(argv).then((ok) => ok ? { ok: true } : spawnLaunch(argv));
}

// The running reader listens on ~/.cache/glass-reader/reader.sock (main.js). Handing
// the request over there takes milliseconds; starting Electron again takes a second.
function viaSocket(argv) {
  return new Promise((resolve) => {
    const c = require('node:net').createConnection(IPC_PATH);
    const done = (ok) => { clearTimeout(t); c.destroy(); resolve(ok); };
    const t = setTimeout(() => done(false), 1500);
    let buf = '';
    c.on('connect', () => c.write(JSON.stringify({ argv, cwd: process.cwd() }) + '\n'));
    c.on('data', (d) => { buf += d; if (buf.includes('\n')) done(buf.startsWith('ok')); });
    c.on('error', () => done(false));
  });
}

function spawnLaunch(argv) {
  return new Promise((resolve) => {
    const child = IS_WIN
      ? spawn(process.execPath, [WIN_READER, ...argv], { detached: true, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
      : spawn('bash', [LAUNCHER, ...argv], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const done = (r) => { clearTimeout(timer); child.stderr.destroy(); child.unref(); resolve(r); };
    const timer = setTimeout(() => done({ ok: true }), 4000);
    child.on('error', (e) => done({ ok: false, error: e.message }));
    child.on('exit', (code) => {
      if (code === 0) return done({ ok: true });
      const fatal = err.split('\n').find((l) => /FATAL|One-time setup|Error/.test(l)) || err.trim().split('\n').pop() || `exit code ${code}`;
      const hint = /sandbox/i.test(fatal) ? `\nFix once with:  sudo ${path.join(__dirname, '..', 'scripts', 'install-apparmor.sh')}` : '';
      done({ ok: false, error: fatal.replace(/^\[[^\]]*\]\s*/, '').trim() + hint });
    });
  });
}

function detached(cmd, argv) {
  const child = spawn(cmd, argv, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

// Desktop notification with a "Read" button. Talks to the notification service over
// D-Bus directly (notify-send drops buttons in some sandboxed environments), then waits
// up to 15 minutes for the click. Falls back to a plain notify-send.
function notify(title, words) {
  if (process.env.GR_CLAUDE_NOTIFY === '0') return;
  const head = `Claude’s answer is ready: ${title}`;
  const body = `${words.toLocaleString()} words · press Ctrl+Alt+R, or click Read`;
  const gv = (s) => JSON.stringify(s); // a JSON string is a valid GVariant string literal
  const script = `
    if ! command -v gdbus >/dev/null; then exec notify-send -a "Glass Reader" "$1" "$2"; fi
    id=$(gdbus call --session --dest org.freedesktop.Notifications --object-path /org/freedesktop/Notifications \\
      --method org.freedesktop.Notifications.Notify '"Glass Reader"' 0 '"accessories-text-editor"' "$4" "$5" \\
      '["default", "Read", "read", "Read"]' '{}' 0 | grep -o '[0-9]\\+' | head -1)
    [ -n "$id" ] || exit 0
    exec 3< <(exec timeout 900 gdbus monitor --session --dest org.freedesktop.Notifications --object-path /org/freedesktop/Notifications)
    mon=$!
    while read -r line <&3; do
      case "$line" in
        *"ActionInvoked (uint32 $id, 'read')"*|*"ActionInvoked (uint32 $id, 'default')"*) bash "$3" --show; break ;;
        *"NotificationClosed (uint32 $id,"*) break ;;
      esac
    done
    kill "$mon" 2>/dev/null`;
  detached('bash', ['-c', script, 'notify', head, body, LAUNCHER, gv(head), gv(body)]);
}

// Errors reach a terminal when there is one, and a notification when run from a shortcut.
function fail(msg) {
  console.error(msg);
  process.exitCode = 1;
  if (process.stderr.isTTY) return;
  if (IS_WIN) viaSocket([`--error=${msg}`]); // the running reader shows it as a tray notification
  else detached('notify-send', ['-a', 'Glass Reader', '-i', 'dialog-warning', 'Glass Reader', msg]);
}

// ---------- main ----------

async function readStdin() {
  if (process.stdin.isTTY) return '';
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The kitty window with focus right now, or null. The record is written by
// kitty_focus_watcher.py; ignore it if the shell it names has gone.
function kittyFocus() {
  const f = readJSON(path.join(HOME, '.cache', 'glass-reader', 'kitty-focus.json'));
  if (!f || !f.focused || !(f.pid > 0)) return null;
  try { process.kill(f.pid, 0); } catch { return null; }
  return f;
}

async function main(args) {
  const has = (f) => args.includes(f);
  const argVal = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };

  if (has('--hook')) {
    let input = {};
    try { input = JSON.parse(await readStdin() || '{}'); } catch { /* ignore */ }
    const transcript = input.transcript_path;
    if (!transcript || !fs.existsSync(transcript)) return;
    let last = null;
    for (let i = 0; i < 4; i++) { // the final message can land a moment after the hook fires
      last = turns(tailEntries(transcript)).pop();
      if (last?.text) break;
      await sleep(350);
    }
    if (!last?.text || wordCount(last.text) < MIN_WORDS) return;
    const s = liveSessions().find((x) => x.sessionId === input.session_id);
    const doc = writeSessionDoc({ transcript, sessionId: input.session_id, name: s?.name, cwd: input.cwd, session: s });
    if (!doc) return;
    const title = firstLine(last.prompt || last.trigger || '', 90) || 'Claude’s answer';
    if (IS_WIN) {
      // The reader queues it and announces it itself (a tray notification; click it to read).
      const note = process.env.GR_CLAUDE_NOTIFY === '0' ? [] : [`--note=${title}\n${wordCount(last.text)}`];
      await launch(['--queue', doc.file, ...note]);
      return;
    }
    detached('bash', [LAUNCHER, '--queue', doc.file]);
    notify(title, wordCount(last.text));
    return;
  }

  const pick = async (why) => {
    const r = await launch(['--claude-picker']);
    if (!r.ok) return fail(`Glass Reader couldn't open: ${r.error}`);
    console.log(why ? `${why} Opened the session picker.` : 'Opened the session picker.');
  };
  if (has('--pick')) return pick();

  // Global shortcut: if a kitty window has focus (kitty_focus_watcher.py records it),
  // open the session in that tab; anywhere else, show the picker.
  if (has('--focused') && IS_WIN) {
    const f = focusedSessionWin();
    if (!f.session) return pick(f.several ? `${f.several} Claude Code sessions in that window.` : '');
    args.push('--session', f.session.sessionId);
  } else if (has('--focused')) {
    const f = kittyFocus();
    if (!f) return pick();
    args.push('--pid', String(f.pid));
  }

  // Which conversation: an explicit transcript, the session owning a process
  // (kitty shortcut), or the session this command was typed in (`! claude-read`).
  let target = null;
  if (argVal('--transcript')) target = { transcript: argVal('--transcript') };
  else {
    let s = null;
    const pids = (argVal('--pid') || '').split(',').map(Number).filter((n) => n > 0);
    if (pids.length) s = sessionForPids(pids);
    const id = argVal('--session');
    if (!s && id) s = liveSessions().find((x) => x.sessionId === id) || { sessionId: id };
    const envId = process.env.CLAUDE_CODE_SESSION_ID;
    if (!s && envId) s = liveSessions().find((x) => x.sessionId === envId) || { sessionId: envId };
    // No session id in the environment: the Claude Code process this command runs under, if any.
    if (!s && has('--last')) s = sessionForPids([process.pid]);
    if (s) {
      const transcript = transcriptFor(s.sessionId, s.cwd);
      if (transcript) target = { transcript, sessionId: s.sessionId, name: s.name, cwd: s.cwd, session: s };
    }
  }
  if (!target) return pick(argVal('--pid') ? 'No Claude Code session in this tab.' : 'Couldn’t tell which Claude Code session you mean.');

  const doc = writeSessionDoc(target);
  if (!doc) return pick('That session has no answers yet.');
  if (has('--print')) { console.log(doc.file); return; }
  const r = await launch([doc.file]);
  if (!r.ok) return fail(`Glass Reader couldn't open: ${r.error}`);
  console.log(`Opened in Glass Reader: "${firstLine(doc.last.prompt || doc.last.trigger || '', 60)}" (${wordCount(doc.last.text).toLocaleString()} words).`);
}

// Reads what the picker and Ctrl+Alt+C will need, so their first use is quick too.
// For the reader process to call once it's up (and now and then: it's cheap when nothing changed).
function warm() {
  try { sessionSummaries(); } catch { /* nothing to warm */ }
  try { historySummaries(); } catch { /* nothing to warm */ }
}

module.exports = {
  liveSessions, sessionSummaries, historySummaries, docForSession, sessionForPids, focusedSessionWin, winTable,
  turns, buildMarkdown, main, launch, fail, IPC_PATH,
  warm, keepWarm, growingFile, readRange, statOf, writeSessionDoc,
};

// Loaded by the reader itself (windows/reader.js, main.js), which runs for hours: read
// ahead, and keep up now and then, so Ctrl+Alt+C finds the sessions read already.
const inReader = () => !!require.main?.filename && [path.join(__dirname, '..', 'windows', 'reader.js'), path.join(__dirname, '..', 'main.js')]
  .some((p) => path.resolve(require.main.filename).toLowerCase() === path.resolve(p).toLowerCase());
function keepWarm(fn) {
  if (!inReader()) return;
  setTimeout(fn, 1500).unref();
  setInterval(fn, 60000).unref();
}
keepWarm(warm);

if (require.main === module) {
  const args = process.argv.slice(2);
  main(args).catch((err) => { console.error(err); process.exit(args.includes('--hook') ? 0 : 1); });
}
