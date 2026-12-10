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

// Every rollout: { p, id, m } (m: when it last changed), newest first.
function rollouts() {
  const out = [];
  const walk = (d, depth) => {
    let es = [];
    try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) {
        const m = e.name.match(ID);
        if (!m) continue;
        try { out.push({ p, id: m[1].toLowerCase(), m: fs.statSync(p).mtimeMs }); } catch { /* gone */ }
      }
    }
  };
  walk(path.join(HOME, 'sessions'), 0);
  walk(path.join(HOME, 'archived_sessions'), 0);
  return out.sort((a, b) => b.m - a.m);
}
const rolloutFor = (id) => rollouts().find((r) => r.id === String(id).toLowerCase()) || null;

// Thread names as Codex shows them (session_index.jsonl: renames are appended, last wins).
function threadNames() {
  const names = new Map();
  let text = '';
  try { text = fs.readFileSync(path.join(HOME, 'session_index.jsonl'), 'utf8'); } catch { return names; }
  for (const l of text.split('\n')) {
    try { const o = JSON.parse(l); if (o.id && o.thread_name) names.set(String(o.id).toLowerCase(), String(o.thread_name)); } catch { /* partial line */ }
  }
  return names;
}

const readLines = (file) => {
  const out = [];
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* partial line */ }
  }
  return out;
};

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
  const entries = readLines(r.p);
  const all = threadTurns(entries);
  if (!all.length) return null;
  const meta = metaOf(entries);
  const name = threadNames().get(r.id) || '';
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `thread-${r.id}.md`);
  fs.writeFileSync(file, claude.buildMarkdown(all, { name, cwd: meta.cwd, agent: 'Codex' }));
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
  const since = Date.now() - days * 864e5;
  const out = [];
  for (const r of rollouts().filter((x) => x.m >= since && !/[\\/]archived_sessions[\\/]/.test(x.p)).slice(0, keep ? max * 4 : max)) {
    if (out.length >= max) break;
    let entries = [];
    try { entries = readLines(r.p); } catch { continue; }
    const meta = metaOf(entries);
    if (isSubagent(meta) || (keep && !keep(meta, whereOf(meta)))) continue;
    const all = threadTurns(entries);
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
function threadForWindow(table) {
  if (!table?.fg) return null;
  const kids = new Map();
  for (const [c, p] of table.ppid) { if (c === p) continue; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(c); }
  const found = [], queue = [table.fg], seen = new Set();
  for (let n = 0; queue.length && n < 5000; n++) {
    const p = queue.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    if (/^codex$/i.test(table.name.get(p) || '')) found.push(p);
    queue.push(...(kids.get(p) || []));
  }
  if (!found.length) return null;
  const all = rollouts();
  const title = norm(table.title);
  if (title) {
    const names = threadNames();
    const hit = all.find((r) => { const n = norm(names.get(r.id)); return n && (n === title || title.includes(n)); });
    if (hit) return hit.id;
  }
  // FILETIME (100 ns since 1601) → ms since 1970.
  const started = Math.min(...found.map((p) => Number(BigInt(table.start.get(p) || '0') / 10000n) - 11644473600000).filter((x) => x > 0));
  const since = Number.isFinite(started) ? started - 60000 : Date.now() - 864e5;
  // (Not an archived thread: a running CLI writes to sessions/.)
  return all.find((r) => r.m >= since && !/[\\/]archived_sessions[\\/]/.test(r.p))?.id || null;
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

module.exports = { rollouts, threadNames, threadTurns, promptOf, docForThread, threadSummaries, threadForWindow, desktopTarget, HOME };
