'use strict';
// Codex threads as Glass Reader documents: the Codex CLI in a terminal, its VS Code
// extension, and the Codex side of the ChatGPT desktop app all write a thread to
// ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl (archived ones to
// ~/.codex/archived_sessions/). Read the same way as Claude Code sessions
// (claude-to-reader.js): each prompt a heading, the answer under it, opening at the latest.
//
// The ChatGPT desktop app (ChatGPT.exe, package OpenAI.Codex) holds ChatGPT chats too.
// Which one is open: the route it last showed (~/.codex/.codex-global-state.sqlite) and
// its catalog of chats and threads (~/.codex/sqlite/codex.db), read with Node's built-in
// SQLite, read-only. Only those two things are read from them.
//
// Loaded by windows/reader.js (and main.js) for Ctrl+Alt+C and the session picker.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const claude = require('./claude-to-reader.js');

const HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const OUT_DIR = path.join(os.homedir(), '.cache', 'glass-reader', 'codex');
const KEEP = 40;
const ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

// ---------- the threads on disk ----------
// The reader keeps this module loaded, so what it has read stays read (see
// claude-to-reader's growingFile): folders are listed again when they change, and a
// rollout is parsed once, then only what was appended to it.

const { statOf } = claude;
const ARCHIVED = /[\\/]archived_sessions[\\/]/;

// A folder's entries, listed again when it changes (and every 10 s regardless).
const dirCache = new Map(); // dir → { mtimeMs, at, files: [], dirs: [] }
function listDir(d) {
  const st = statOf(d);
  if (!st) { dirCache.delete(d); return null; }
  const c = dirCache.get(d);
  if (c && c.mtimeMs === st.mtimeMs && Date.now() - c.at < 10000) return c;
  const out = { mtimeMs: st.mtimeMs, at: Date.now(), files: [], dirs: [] };
  try {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) out.dirs.push(e.name);
      else if (e.isFile()) out.files.push(e.name);
    }
  } catch { return null; }
  dirCache.set(d, out);
  return out;
}

// When each rollout last changed. Recent ones (written in the last few days, or by a
// running Codex) are looked at every time; the rest every 30 s.
const mtimes = new Map(); // path → { m, at }
let liveNow = new Set();

// Every rollout: { p, id, m } (m: when it last changed), newest first.
function rollouts() {
  const out = [];
  const now = Date.now();
  liveNow = new Set(liveCodexThreads());
  const walk = (d, depth) => {
    const l = listDir(d);
    if (!l) return;
    for (const name of l.dirs) if (depth < 4) walk(path.join(d, name), depth + 1);
    for (const name of l.files) {
      if (!/^rollout-.*\.jsonl$/.test(name)) continue;
      const m = name.match(ID);
      if (!m) continue;
      const p = path.join(d, name), id = m[1].toLowerCase();
      let t = mtimes.get(p);
      if (!t || now - t.at > 30000 || now - t.m < 4 * 864e5 || liveNow.has(id)) {
        const st = statOf(p);
        if (!st) { mtimes.delete(p); continue; }
        t = { m: st.mtimeMs, at: now };
        mtimes.set(p, t);
      }
      out.push({ p, id, m: t.m });
    }
  };
  walk(path.join(HOME, 'sessions'), 0);
  walk(path.join(HOME, 'archived_sessions'), 0);
  return out.sort((a, b) => b.m - a.m);
}
function rolloutFor(id) {
  id = String(id || '').toLowerCase();
  // Codex's index knows where it is; else look.
  const row = threadIndex().get(id);
  if (row?.path) {
    const st = statOf(row.path);
    if (st) return { p: row.path, id, m: st.mtimeMs };
  }
  return rollouts().find((r) => r.id === id) || null;
}

// Codex's own index of threads (~/.codex/state_<n>.sqlite, table threads): where each
// rollout is, the folder, which app started it, whether it's a helper. Only those
// columns. Read again when the database changes. Map id → { path, cwd, originator,
// source, archived, created, name }; empty if there's no such database (older Codex).
let indexCache = { key: '', rows: new Map() };
function threadIndex() {
  let file = '';
  const l = listDir(HOME);
  if (l) {
    const n = (f) => Number((f.match(/^state_(\d+)\.sqlite$/) || [])[1] || -1);
    file = l.files.filter((f) => n(f) >= 0).sort((a, b) => n(b) - n(a))[0] || '';
  }
  if (!file) return indexCache.rows;
  file = path.join(HOME, file);
  const key = [file, statOf(file)?.mtimeMs, statOf(file + '-wal')?.mtimeMs, statOf(file + '-wal')?.size].join('|');
  if (key === indexCache.key) return indexCache.rows;
  const rows = new Map();
  const d = db(file);
  if (d) {
    try {
      const cols = new Set(d.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
      const want = ['id', 'rollout_path', 'cwd', 'originator', 'source', 'archived', 'created_at_ms', 'name'].filter((c) => cols.has(c));
      if (want.includes('id')) {
        for (const r of d.prepare(`SELECT ${want.join(', ')} FROM threads`).all()) {
          rows.set(String(r.id).toLowerCase(), {
            path: r.rollout_path ? String(r.rollout_path) : '',
            cwd: r.cwd ? String(r.cwd) : '',
            originator: r.originator ? String(r.originator) : '',
            source: parseSource(r.source),
            archived: !!r.archived,
            created: Number(r.created_at_ms) || 0,
            name: r.name ? String(r.name) : '',
          });
        }
      }
    } catch { /* another schema */ } finally { d.close(); }
  }
  indexCache = { key, rows };
  return rows;
}
// "vscode", or a helper's '{"subagent":…}'.
const parseSource = (s) => {
  s = s == null ? '' : String(s);
  if (!s.startsWith('{')) return s;
  try { return JSON.parse(s); } catch { return s; }
};

// Thread names as Codex shows them (session_index.jsonl: renames are appended, last wins).
const namesCache = new Map();
function threadNames() {
  const c = claude.growingFile(namesCache, path.join(HOME, 'session_index.jsonl'), {
    init: () => ({ names: new Map() }),
    parse: (o, c) => { if (o.id && o.thread_name && c.names) c.names.set(String(o.id).toLowerCase(), String(o.thread_name)); return null; },
    limit: 1,
  });
  const names = new Map(c?.names || []);
  // A name the index has and the log doesn't yet.
  for (const [id, r] of threadIndex()) if (r.name && !names.has(id)) names.set(id, r.name);
  return names;
}

// What threadTurns() and metaOf() need of a rollout entry; null for the rest (tool calls,
// their output, reasoning: most of a rollout).
const slimContent = (cs) => (Array.isArray(cs) ? cs.map((c) => ({ type: c?.type, text: typeof c?.text === 'string' ? c.text : undefined })) : []);
function slimRollout(e) {
  const p = e?.payload || {};
  if (e?.type === 'session_meta') return { type: e.type, payload: { id: p.id, cwd: p.cwd, originator: p.originator, source: p.source } };
  if (p.type === 'item_completed' && /^(UserMessage|AgentMessage)$/.test(p.item?.type || '')) {
    return { type: e.type, timestamp: e.timestamp, payload: { type: p.type, item: { type: p.item.type, phase: p.item.phase, content: slimContent(p.item.content) } } };
  }
  if (e?.type === 'response_item' && p.type === 'message') {
    return { type: e.type, timestamp: e.timestamp, payload: { type: p.type, role: p.role, phase: p.phase, content: slimContent(p.content) } };
  }
  return null;
}
const rolloutCache = new Map();
// A rollout, parsed: { items, ... } (null if it can't be read).
const rolloutState = (file) => {
  try { return claude.growingFile(rolloutCache, file, { init: () => ({}), parse: slimRollout, limit: 60 }); } catch { return null; }
};
const rolloutEntries = (c) => (c.tail.length ? c.items.concat(c.tail) : c.items);
// Its answers and its session_meta, worked out once per change.
function rolloutInfo(file) {
  const c = rolloutState(file);
  if (!c) return null;
  if (!c.derived) { const es = rolloutEntries(c); c.derived = { turns: threadTurns(es), meta: metaOf(es) }; }
  return c.derived;
}

const readLines = (file) => {
  const out = [];
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* partial line */ }
  }
  return out;
};

// ---------- running Codex ----------
// A running Codex holds ~/.codex/thread-writer-locks/<thread id>.lock locked (LockFileEx)
// for each thread it's writing. On Windows a locked file can't be read by anyone else,
// so trying to read a byte of it says whether it's held, without disturbing the lock.
// Returns the thread ids that are locked now ([] where locks can't be seen this way).
function liveCodexThreads() {
  const dir = path.join(HOME, 'thread-writer-locks');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return []; }
  const out = [], buf = Buffer.alloc(1);
  for (const f of files) {
    const m = f.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i);
    if (!m) continue;
    let fd = null;
    try {
      fd = fs.openSync(path.join(dir, f), 'r');
      fs.readSync(fd, buf, 0, 1, 0);
    } catch (e) {
      if (e.code === 'EBUSY') out.push(m[1].toLowerCase()); // ERROR_LOCK_VIOLATION or a sharing violation
    } finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  return out;
}

// When a thread was started: Codex's index, else its id (a UUIDv7 starts with the time).
function createdAt(id, row) {
  if (row?.created) return row.created;
  const hex = String(id).replace(/-/g, '');
  return hex[12] === '7' ? parseInt(hex.slice(0, 12), 16) : 0;
}

// What you typed, without what Codex puts around it. Returns { kind: 'user', text },
// { kind: 'auto', text } (something that wasn't you typing), or null (plumbing).
const tagText = (t, tag) => (t.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1]?.trim() || '';
function promptOf(t) {
  t = String(t || '').trim();
  if (!t) return null;
  // Context Codex adds to a thread: where it runs, your AGENTS.md, a cancelled turn.
  if (/^<(environment_context|user_instructions|turn_aborted|user_shell_command)\b/.test(t) || /^# AGENTS\.md instructions\b/.test(t)) return null;
  // A voice chat hands over what you said; when it ends, the rest of its transcript.
  if (/^<realtime_delegation>/.test(t)) {
    if (tagText(t, 'source')) return { kind: 'auto', text: 'The voice chat ended' };
    const said = tagText(t, 'input');
    return said ? { kind: 'user', text: said } : null;
  }
  return { kind: 'user', text: t };
}

// The thread as answers, oldest first: { prompt, extra, trigger, text, ts } like
// claude-to-reader's turns(). An answer is the final_answer message(s) of a turn; the
// commentary before it ("I'll look at…") is narration. A turn with no final answer yet
// (still working, or stopped) is left out.
//
// Newer rollouts log each message once as an item (event_msg item_completed: what you
// typed, without the wrappers); older ones only as response_item messages. One or the
// other, never both, or every message would come twice.
function threadTurns(entries) {
  const items = entries.some((e) => e.payload?.type === 'item_completed' && /^(UserMessage|AgentMessage)$/.test(e.payload.item?.type || ''));
  const msgs = [];
  for (const e of entries) {
    const p = e.payload || {};
    if (items && p.type === 'item_completed') {
      const it = p.item || {};
      const text = (it.content || []).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('');
      const images = (it.content || []).filter((c) => /image/i.test(c?.type || '')).length;
      if (it.type === 'UserMessage') msgs.push({ role: 'user', text: text || (images ? '[Image]' : ''), ts: e.timestamp });
      else if (it.type === 'AgentMessage') msgs.push({ role: 'assistant', text, phase: it.phase || '', ts: e.timestamp });
    } else if (!items && e.type === 'response_item' && p.type === 'message') {
      const text = (p.content || []).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('');
      if (p.role === 'user') msgs.push({ role: 'user', text, ts: e.timestamp });
      else if (p.role === 'assistant') msgs.push({ role: 'assistant', text, phase: p.phase || '', ts: e.timestamp });
    }
  }
  const out = [];
  let cur = null;
  const close = () => {
    if (!cur) return;
    const text = cur.final.join('\n\n').trim();
    if (text) {
      const prompt = cur.prompts.shift() || '';
      out.push({ prompt, extra: cur.prompts, trigger: prompt ? '' : cur.trigger || 'Codex continued', text, ts: cur.ts });
    }
    cur = null;
  };
  for (const m of msgs) {
    if (m.role === 'user') {
      const u = promptOf(m.text);
      if (!u) continue;
      // Typed while Codex was still working on the last one: part of that turn.
      if (cur && !cur.final.length && u.kind === 'user' && cur.prompts.length) { cur.prompts.push(u.text); continue; }
      close();
      cur = { prompts: u.kind === 'user' ? [u.text] : [], trigger: u.kind === 'auto' ? u.text : '', final: [], ts: m.ts };
    } else {
      if (!cur) cur = { prompts: [], trigger: '', final: [], ts: m.ts };
      // Old rollouts have no phase: every message counts, the last one most.
      if (m.phase === 'final_answer' || !m.phase) { if (!m.phase) cur.final = []; if (m.text.trim()) cur.final.push(m.text); }
    }
  }
  close();
  return out;
}

const metaOf = (entries) => entries.find((e) => e.type === 'session_meta')?.payload || {};
const WHERE = { cli: 'Terminal', exec: 'Terminal', vscode: 'VS Code', desktop: 'ChatGPT app' };
// Which app wrote it: "originator" says (codex_vscode, codex-tui, codex_work_desktop);
// "source" says "vscode" for all of them, so it's only the fallback.
const whereOf = (meta) => {
  const o = String(meta.originator || '');
  if (/desktop/.test(o)) return 'ChatGPT app';
  if (/vscode/.test(o)) return 'VS Code';
  if (/tui|cli|exec/.test(o)) return 'Terminal';
  return WHERE[typeof meta.source === 'string' ? meta.source : ''] || 'Codex';
};
// Codex's own helpers (a "guardian" reviewing a step): not threads you had.
const isSubagent = (meta) => !!(meta.source && typeof meta.source === 'object' && meta.source.subagent);

// Writes the thread's document; returns { file, last } or null if there's nothing to read.
function docForThread(id) {
  const r = rolloutFor(id);
  if (!r) return null;
  const c = rolloutState(r.p);
  const info = rolloutInfo(r.p);
  if (!c || !info) return null;
  const all = info.turns;
  if (!all.length) return null;
  const cwd = info.meta.cwd || threadIndex().get(r.id)?.cwd || '';
  const name = threadNames().get(r.id) || '';
  const file = path.join(OUT_DIR, `thread-${r.id}.md`);
  // Nothing new since the last time: the document is already written.
  const key = [c.size, c.mtimeMs, name, cwd].join('\n');
  if (c.doc?.key === key && fs.existsSync(file)) return { file, last: all[all.length - 1] };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(file, claude.buildMarkdown(all, { name, cwd, agent: 'Codex' }));
  c.doc = { key };
  prune();
  return { file, last: all[all.length - 1] };
}

function prune() {
  try {
    const files = fs.readdirSync(OUT_DIR).filter((f) => f.endsWith('.md'))
      .map((f) => ({ f, m: fs.statSync(path.join(OUT_DIR, f)).mtimeMs })).sort((a, b) => b.m - a.m);
    for (const { f } of files.slice(KEEP)) fs.unlinkSync(path.join(OUT_DIR, f));
  } catch { /* ignore */ }
}

const words = (s) => (s.match(/\S+/g) || []).length;
const firstLine = (s, max) => {
  const l = (String(s || '').split('\n').find((x) => x.trim()) || '').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim();
  return l.length > max ? l.slice(0, max - 1).trimEnd() + '…' : l;
};

// Recent threads for the session picker, in its format (ids start with "codex:").
// keep(meta, where) narrows them down (VS Code: its own threads in that window's folders).
function threadSummaries({ days = 3, max = 12, keep = null } = {}) {
  const names = threadNames();
  const index = threadIndex();
  const since = Date.now() - days * 864e5;
  const out = [];
  // Codex's helpers don't take a place in the list: they're left out before counting,
  // from Codex's index where it has the thread (no need to read the rollout for that).
  const skip = (meta) => isSubagent(meta) || (keep && !keep(meta, whereOf(meta)));
  let looked = 0;
  for (const r of rollouts()) {
    if (out.length >= max || looked >= max * 6) break;
    if (r.m < since || ARCHIVED.test(r.p)) continue;
    const row = index.get(r.id);
    if (row && skip(row)) continue;
    looked++;
    const info = rolloutInfo(r.p);
    if (!info) continue;
    const meta = { ...(row || {}), ...info.meta };
    if (skip(meta)) continue;
    const all = info.turns;
    if (!all.length) continue;
    const last = all[all.length - 1];
    out.push({
      sessionId: 'codex:' + r.id,
      name: names.get(r.id) || firstLine(all[0].prompt || last.trigger, 80) || 'Codex thread',
      project: meta.cwd ? path.basename(meta.cwd) : '',
      cwd: meta.cwd || '',
      kind: 'codex',
      where: whereOf(meta),
      status: '',
      at: Date.parse(last.ts || '') || r.m,
      prompt: firstLine(last.prompt || last.trigger, 110),
      words: words(last.text),
      answers: all.length,
    });
  }
  return out;
}

// ---------- which thread you mean ----------

const norm = (x) => String(x || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// A Codex CLI running in the focused terminal (Windows: the process table from
// procs.cs). Codex doesn't say which thread a process writes, so: a thread whose name
// is the window's title (the active tab's), else the thread written last since that
// process started. Returns a thread id, or null.
//
// Which threads are being written right now is known from their writer locks
// (liveCodexThreads), so only those count, less the ones the VS Code extension or the
// desktop app hold. Among them: the one holding the lock, if the process table says
// which process holds which (table.locks); else the one named like the window's title;
// else, for one CLI, the thread it started (created closest after it started); else the
// one written last. Without locks to go by (an older Codex), the newest rollout written
// since the process started, as before.
function threadForWindow(table) {
  if (!table?.fg) return null;
  const kids = new Map();
  for (const [c, p] of table.ppid) { if (c === p) continue; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(c); }
  const found = [], queue = [table.fg], seen = new Set();
  for (let n = 0; n < queue.length && n < 5000; n++) {
    const p = queue[n];
    if (seen.has(p)) continue;
    seen.add(p);
    if (/^codex$/i.test(table.name.get(p) || '')) found.push(p);
    queue.push(...(kids.get(p) || []));
  }
  if (!found.length) return null;

  // The holder of a thread's lock, when the table knows it: exact.
  if (table.locks?.size) {
    const mine = new Set(found);
    const held = [...table.locks].filter(([, pid]) => mine.has(pid)).map(([id]) => id).filter((id) => rolloutFor(id));
    if (held.length === 1) return held[0];
    if (held.length > 1) return pickByTitle(held, table.title) || newest(held);
  }

  // FILETIME (100 ns since 1601) → ms since 1970.
  const startOf = (p) => { try { return Number(BigInt(table.start.get(p) || '0') / 10000n) - 11644473600000; } catch { return 0; } };
  const starts = found.map(startOf).filter((x) => x > 0);
  const index = threadIndex();
  const metaFor = (r) => index.get(r.id) || rolloutInfo(r.p)?.meta || {};
  // A CLI's thread (a running CLI writes to sessions/), not a helper's, nor one the VS
  // Code extension or the ChatGPT app writes.
  const all = rollouts().filter((r) => {
    if (ARCHIVED.test(r.p)) return false;
    const meta = metaFor(r);
    return !isSubagent(meta) && !/VS Code|ChatGPT app/.test(whereOf(meta));
  });
  const live = new Set(liveCodexThreads());
  if (live.size) {
    // Locks are kept here, so a CLI thread that isn't locked isn't the one being written.
    // None locked: this CLI hasn't started a thread yet.
    const cands = all.map((r) => r.id).filter((id) => live.has(id));
    if (!cands.length) return null;
    if (cands.length === 1) return cands[0];
    if (cands.length) {
      const named = pickByTitle(cands, table.title);
      if (named) return named;
      if (starts.length === 1) {
        // The thread this CLI started: created at, or just after, its start.
        const s = starts[0];
        const after = cands.map((id) => ({ id, c: createdAt(id, index.get(id)) })).filter((x) => x.c >= s - 5000).sort((a, b) => a.c - b.c);
        if (after.length) return after[0].id;
      }
      return newest(cands);
    }
  }
  const title = norm(table.title);
  if (title) {
    const hit = pickByTitle(all.map((r) => r.id), table.title);
    if (hit) return hit;
  }
  const started = starts.length ? Math.min(...starts) : NaN;
  const since = Number.isFinite(started) ? started - 60000 : Date.now() - 864e5;
  return all.find((r) => r.m >= since)?.id || null;
}

// Of these thread ids, the one named like the window ("✳ Fix the tests"): an exact
// name first, else one the title contains (the longest), else null.
function pickByTitle(ids, windowTitle) {
  const title = norm(windowTitle);
  if (!title) return null;
  const names = threadNames();
  const named = ids.map((id) => ({ id, n: norm(names.get(id)) })).filter((x) => x.n);
  const exact = named.filter((x) => x.n === title);
  if (exact.length) return newest(exact.map((x) => x.id));
  const loose = named.filter((x) => x.n.length >= 3 && title.includes(x.n)).sort((a, b) => b.n.length - a.n.length);
  return loose[0]?.id || null;
}
// Of these thread ids, the one written last.
function newest(ids) {
  const set = new Set(ids);
  return rollouts().find((r) => set.has(r.id))?.id || ids[0] || null;
}

let sqlite = null;
const db = (file) => {
  try {
    if (!sqlite) {
      // Node's SQLite is still marked experimental: don't print its warning.
      const warn = process.emitWarning;
      process.emitWarning = (w, ...a) => (/SQLite/i.test(String(w?.message || w)) ? undefined : warn.call(process, w, ...a));
      try { sqlite = require('node:sqlite'); } finally { process.emitWarning = warn; }
    }
    return new sqlite.DatabaseSync(file, { readOnly: true });
  } catch { return null; }
};

// What the ChatGPT desktop app shows, from its route and the title of the window's
// document (host.cs reads it through UI Automation; '' if unknown).
//   { kind: 'codex', id }            a Codex thread (on disk here)
//   { kind: 'chatgpt', id, title }   a ChatGPT chat (id may be '' if only the title is known)
//   null                             neither (settings, a new chat, another page)
function desktopTarget(title = '') {
  let route = '';
  const g = db(path.join(HOME, '.codex-global-state.sqlite'));
  if (g) {
    try {
      // Only this one setting: the same table holds sign-in material for chats.
      const r = g.prepare("SELECT value FROM settings WHERE key = 'desktop-last-route-v1' ORDER BY rowid DESC LIMIT 1").get();
      route = r ? String(JSON.parse(r.value) || '') : '';
    } catch { /* not there */ } finally { g.close(); }
  }
  const catalog = new Map(); // id → { title, kind }
  const d = db(path.join(HOME, 'sqlite', 'codex.db'));
  if (d) {
    try {
      for (const r of d.prepare('SELECT thread_id, display_title, source_kind, source_updated_at FROM local_thread_catalog ORDER BY source_updated_at DESC').all()) {
        catalog.set(String(r.thread_id).toLowerCase(), { title: String(r.display_title || ''), kind: String(r.source_kind || '') });
      }
    } catch { /* an older app */ } finally { d.close(); }
  }
  const names = threadNames();
  const t = norm(title);
  const titleOf = (id) => catalog.get(id)?.title || names.get(id) || '';
  const target = (id, how) => {
    if (rolloutFor(id)) return { kind: 'codex', id, how };
    const c = catalog.get(id);
    if (c && c.kind !== 'chatgpt') return null; // a Codex thread that isn't on this computer
    return { kind: 'chatgpt', id, title: titleOf(id) || title, how };
  };
  // The route (/c/<chat>, or a thread's), when it agrees with the window, or the window couldn't say.
  const fromRoute = (route.match(ID) || [])[1]?.toLowerCase();
  const known = fromRoute && (/^\/c\//.test(route) || catalog.has(fromRoute) || rolloutFor(fromRoute));
  if (known && (!t || norm(titleOf(fromRoute)) === t)) return target(fromRoute, 'route');
  if (!t) return null;
  // Else the window's title: a Codex thread, or a chat, by that name (the newest).
  const local = rollouts().find((r) => norm(names.get(r.id)) === t);
  if (local) return { kind: 'codex', id: local.id, how: 'title' };
  for (const [id, c] of catalog) if (norm(c.title) === t) return target(id, 'title');
  // An app that keeps no catalog (the older ChatGPT app): the browser can look the title
  // up. With a catalog, a title not in it is some other page (settings, a new chat).
  return catalog.size ? null : { kind: 'chatgpt', id: '', title, how: 'title only' };
}

// Reads what the picker and Ctrl+Alt+C will need, so their first use is quick too.
function warm() {
  try { threadSummaries(); } catch { /* nothing to warm */ }
}

claude.keepWarm(warm); // in the reader's own process only

module.exports = {
  rollouts, threadNames, threadTurns, promptOf, docForThread, threadSummaries, threadForWindow, desktopTarget, HOME,
  liveCodexThreads, threadIndex, warm,
};
