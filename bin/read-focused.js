#!/usr/bin/env node
// Ctrl+Alt+C: read whatever has focus.
//
// GNOME on Wayland won't tell apps which window has focus, so each app reports it
// itself, in ~/.cache/glass-reader/focus/:
//   kitty             kitty_focus_watcher.py   → the Claude Code session in that tab
//   VS Code / Cursor  extension/vscode         → a choice of what that window has open:
//                                                its files, Claude Code sessions, Codex threads
//   Brave / Chrome    extension/standalone     → the article, GitHub README, or selection
//   ChatGPT / Codex   desktop app, via its debugging port (bin/chatgpt-app.js)
// Records can be stale, so at the key press the apps with a socket are asked directly;
// kitty's record is the fallback. VS Code
// and the browser are asked for their content over a private Unix socket. Nothing
// focused that we know → the Claude session picker.
//
// Usage:  read-focused.js [--print] [--from kitty|vscode|browser] [--name Edge]
//                        [--chatgpt ID|- --title TITLE] [--claude ID|- --title TITLE]
//   --print   write the document and print its path instead of opening it
//   --from    ask that kind of app, the focused one first (Windows: the reader knows which
//             window has focus and says so; also for testing)
//   --name    that one, if it's there (Windows); also what to call it in messages
//   --chatgpt a chat open in the ChatGPT desktop app: a connected browser reads it from
//             chatgpt.com (by id, or '-' and --title to look it up by its title)
//   --claude  the same for a chat open in the Claude desktop app, read from claude.ai

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const claude = require('./claude-to-reader.js');
const codex = require('./codex-to-reader.js');
const gptApp = require('./chatgpt-app.js');

const CACHE = path.join(os.homedir(), '.cache', 'glass-reader');
const FOCUS_DIR = path.join(CACHE, 'focus');
const OUT_DIR = path.join(CACHE, 'captures');
const KEEP = 40;
const READER_EXT = /\.(pdf|epub|docx|md|markdown|html?|txt)$/i;

const readJSON = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return pid > 0; } catch (e) { return e.code === 'EPERM'; } };

function records() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(FOCUS_DIR); } catch { /* none yet */ }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const r = readJSON(path.join(FOCUS_DIR, n));
    if (r && alive(r.owner)) { out.push(r); continue; }
    // Its app is gone (crashed or killed before it could clean up).
    if (r) for (const p of [path.join(FOCUS_DIR, n), r.sock]) { try { if (p) fs.unlinkSync(p); } catch { /* ignore */ } }
  }
  const k = readJSON(path.join(CACHE, 'kitty-focus.json')); // written by the kitty watcher
  if (k && k.pid > 0 && alive(k.pid)) out.push({ ...k, app: 'kitty' });
  // The ChatGPT / Codex desktop app: no socket, we reach it through its debugging port.
  const g = gptApp.endpoint();
  if (g) out.push({ app: 'chatgpt', name: 'ChatGPT', owner: g.pid, cdp: true, focused: false, t: 0 });
  return out;
}

function ask(sock, timeout = 8000, msg = { type: 'capture' }) {
  return new Promise((resolve) => {
    let buf = '';
    const c = net.createConnection(sock);
    const done = (v) => { clearTimeout(t); c.destroy(); resolve(v); };
    const t = setTimeout(() => done({ error: 'The app took too long to answer.' }), timeout);
    c.on('connect', () => c.write(JSON.stringify(msg) + '\n'));
    c.on('data', (d) => { buf += d; });
    c.on('end', () => { try { done(JSON.parse(buf)); } catch { done({ error: 'The app sent nothing readable.' }); } });
    c.on('error', (e) => done({ error: e.message }));
  });
}

// ---------- turning a capture into a document ----------

const slug = (s) => (s || 'page').replace(/[\/\\:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'page';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Markdown images with relative paths: point them at the web (GitHub raw) or at the
// file's folder on disk, since the document is saved somewhere else.
function absolutizeMarkdown(md, base) {
  if (!base) return md;
  const fix = (u) => {
    if (/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(u)) return u;
    if (base.startsWith('/')) return path.resolve(base, u);
    // Windows folders (C:\docs): /C:/docs/fig.png, which the reader resolves back to the file.
    if (/^[a-z]:[\\/]/i.test(base)) return '/' + encodeURI(path.win32.resolve(base, u).replace(/\\/g, '/'));
    try { return new URL(u, base.endsWith('/') ? base : base + '/').href; } catch { return u; }
  };
  return md
    .replace(/(!\[[^\]]*\]\()\s*<?([^)\s>]+)>?/g, (_, a, u) => a + fix(u))
    .replace(/(<img\b[^>]*?\bsrc=)(["'])(.*?)\2/gi, (_, a, q, u) => a + q + fix(u) + q);
}

// A unified diff (GitHub's .diff) as a document: what changed, then each file's
// changes as a diff block. Lockfiles, minified and huge files are listed but not shown.
const NOISY = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum|uv\.lock)$|\.(min\.(js|css)|map|snap)$/;
const MAX_FILE_LINES = 800;

function parseDiff(diff) {
  const files = [];
  let f = null;
  for (const line of diff.split('\n')) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) { f = { from: m[1], path: m[2], lines: [], add: 0, del: 0, status: 'modified', binary: false }; files.push(f); continue; }
    if (!f) continue;
    if (!f.lines.length) { // file header
      if (line.startsWith('new file')) { f.status = 'added'; continue; }
      if (line.startsWith('deleted file')) { f.status = 'deleted'; continue; }
      if (line.startsWith('rename from') || line.startsWith('similarity index')) { f.status = 'renamed'; continue; }
      if (line.startsWith('Binary files')) { f.binary = true; continue; }
      if (!line.startsWith('@@')) continue; // index, ---, +++, mode lines
    }
    f.lines.push(line);
    if (line.startsWith('+')) f.add++;
    else if (line.startsWith('-')) f.del++;
  }
  for (const x of files) while (x.lines.length && x.lines[x.lines.length - 1] === '') x.lines.pop();
  return files;
}

function diffMarkdown(r) {
  const files = parseDiff(r.diff || '');
  const add = files.reduce((n, f) => n + f.add, 0), del = files.reduce((n, f) => n + f.del, 0);
  const cell = (s) => String(s).replace(/\|/g, '\\|');
  const out = [`# ${r.title || 'Changes'}`, '',
    `*${[r.scope, r.repo, `${files.length} file${files.length === 1 ? '' : 's'}`, `+${add} −${del}`].filter(Boolean).join(' · ')}*`, ''];
  if (r.intro) out.push(`<div>${r.intro}</div>`, '');
  if (files.length > 1) {
    out.push('## Files', '', '| File | + | − |', '| --- | ---: | ---: |');
    for (const f of files) out.push(`| ${cell(f.path)}${f.status !== 'modified' ? ` (${f.status})` : ''} | ${f.add} | ${f.del} |`);
    out.push('');
  }
  out.push('## Changes', '');
  for (const f of files) {
    out.push(`### ${f.path}`, '');
    const note = [f.status !== 'modified' ? f.status + (f.status === 'renamed' ? ` from ${f.from}` : '') : '', `+${f.add} −${f.del}`].filter(Boolean).join(' · ');
    out.push(`*${note}*`, '');
    if (f.binary) { out.push('*Binary file, not shown.*', ''); continue; }
    if (NOISY.test(f.path)) { out.push('*Generated or lock file, not shown.*', ''); continue; }
    if (f.lines.length > MAX_FILE_LINES) { out.push(`*${f.lines.length.toLocaleString()} lines of changes, too long to show here.*`, ''); continue; }
    if (!f.lines.length) continue;
    const body = f.lines.join('\n');
    const fence = '`'.repeat(Math.max(3, ...(body.match(/`{3,}/g) || []).map((x) => x.length + 1)));
    out.push(fence + 'diff', body, fence, '');
  }
  if (r.url) out.push(`*From ${r.url}*`, '');
  return out.join('\n');
}

function writeDoc(r) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let ext, body;
  const title = r.title || 'Untitled';
  if (r.kind === 'diff') {
    ext = 'md';
    body = diffMarkdown(r);
  } else if (r.kind === 'markdown') {
    ext = 'md';
    body = absolutizeMarkdown(r.content, r.base);
    if (!/^\s*#\s/m.test(body.split('\n').slice(0, 8).join('\n'))) body = `# ${title}\n\n${body}`;
  } else if (r.kind === 'code') {
    ext = 'md';
    const fence = '`'.repeat(Math.max(3, ...(r.content.match(/`{3,}/g) || []).map((f) => f.length + 1)));
    body = `# ${title}\n\n${fence}${r.lang || ''}\n${r.content.replace(/\n$/, '')}\n${fence}\n`;
  } else if (r.kind === 'text') {
    ext = 'txt';
    body = r.content;
  } else { // html
    ext = 'html';
    const meta = [r.byline, r.site || r.chat].filter(Boolean).map(esc).join(' · ');
    const src = r.url ? `<p><em>From <a href="${esc(r.url)}">${esc(r.url.replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, ''))}</a></em></p>` : '';
    body = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body><article>` +
      `<h1>${esc(title)}</h1>${meta ? `<p><em>${meta}</em></p>` : ''}${r.content}${src}</article></body></html>`;
  }
  const file = path.join(OUT_DIR, `${slug(title.replace(/\.(md|markdown|txt|html?|[a-z0-9]{1,5})(?= \(selection\)|$)/i, ''))}.${ext}`);
  fs.writeFileSync(file, body);
  prune();
  return file;
}

function prune() {
  try {
    fs.readdirSync(OUT_DIR).map((n) => path.join(OUT_DIR, n))
      .map((p) => ({ p, t: fs.statSync(p).mtimeMs })).sort((a, b) => b.t - a.t)
      .slice(KEEP).forEach(({ p }) => fs.rmSync(p, { force: true }));
  } catch { /* ignore */ }
}

// One line per capture in ~/.cache/glass-reader/capture.log (last 200 kept), so a
// wrong page can be traced to the app, window and URL it came from.
function log(rec, r) {
  try {
    const f = path.join(CACHE, 'capture.log');
    const line = [new Date().toISOString().slice(0, 19), rec.name || rec.app, r.error ? 'ERROR ' + r.error : r.kind,
      r.url || r.file || '', JSON.stringify(r.title || ''),
      r.debug ? JSON.stringify(r.debug) : ''].join('  ').trimEnd();
    const old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-199) : [];
    fs.writeFileSync(f, [...old, line].join('\n') + '\n');
  } catch { /* ignore */ }
}

// A capture as a file to open. A saved file the reader understands opens as itself:
// relative images work and your place in it is remembered.
const docFile = (r) => (r.kind === 'file' || (r.file && !r.dirty && !r.selection && READER_EXT.test(r.file)) ? r.file : writeDoc(r));

// ---------- VS Code: everything that window has open ----------
// A window can show several files, Claude Code sessions (its panel or terminals) and
// Codex threads at once, and which one you mean is hard to guess, so the reader offers
// them all, what you're looking at first. Entries use the picker's format; a file's id
// is "vscode:" + which window and file, read only when you pick it.

const norm = (x) => String(x || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const inFolder = (p, dir) => { const rel = path.relative(dir, p); return !rel.startsWith('..') && !path.isAbsolute(rel); };
const choiceId = (o) => 'vscode:' + Buffer.from(JSON.stringify(o)).toString('base64url');
const choiceOf = (id) => { try { return JSON.parse(Buffer.from(String(id).slice(7), 'base64url').toString()); } catch { return null; } };

// The one you're looking at goes first, marked active. The extension (0.3+) says where
// you were last (o.focus: a file, a terminal, a Claude Code or Codex tab, and when).
// `sure` says that one was found with confidence, so the reader could open it directly;
// the whole list is returned either way.
//
// The Claude Code and Codex sidebars can't be seen from an extension. A conversation
// with no tab that changed after your last move the window saw (you sent it something,
// or it answered) is taken to be the one you're reading, but not for sure.

// → { app, items, sure, focus } or null if the window's extension is too old to say.
async function vscodeChoices(rec, { table } = {}) {
  const o = await ask(rec.sock, 4000, { type: 'options' });
  if (o?.kind !== 'options') return null;
  const app = /^visual studio code/i.test(o.app || '') ? 'VS Code' : o.app || rec.name || 'VS Code';
  const folders = (o.folders || []).filter(Boolean);
  const tabs = Array.isArray(o.tabs) ? o.tabs : [];
  const terms = (Array.isArray(o.terms) ? o.terms : []).filter((t) => Number.isInteger(t.pid) && t.pid > 0);
  const focus = o.focus && typeof o.focus === 'object' ? o.focus : null;
  // The extension's clock and ours are the same machine's; age is the safer of the two.
  const since = focus ? (Number.isFinite(focus.age) ? Date.now() - focus.age : focus.since || 0) : 0;
  const shown = (kind) => new Map(tabs.filter((t) => t.kind === kind).map((t) => [norm(t.label), t]));
  const where = (f) => { const d = folders.find((x) => inFolder(f, x)); return d ? path.relative(d, f) : f; };

  const files = tabs.filter((t) => t.kind === 'file' || (t.kind === 'preview' && t.active)).map((t) => ({
    sessionId: choiceId({ sock: rec.sock, uri: t.kind === 'file' ? t.uri : null }),
    kind: 'file', active: !!t.active, uri: t.uri || null,
    name: t.label + (t.uri && t.uri === o.selection ? ' (selection)' : ''),
    project: '', where: app, unsaved: !!t.dirty || !t.file, preview: t.kind === 'preview',
    status: '', at: 0, words: 0, prompt: t.file ? where(t.file) : '',
  }));

  // Claude Code under this window: its panel's sessions run under the extension host,
  // terminal ones under their shell.
  const pids = [o.host, ...terms.map((t) => t.pid)].filter((p) => Number.isInteger(p) && p > 0);
  let sessions = [];
  try {
    const found = claude.sessionForPids(pids, { table, all: true });
    const recOf = new Map(found.map((s) => [s.sessionId, s]));
    // Which terminal each runs in. On Windows that needs a process table (else every
    // lookup would take its own snapshot); without one, the CLI ones are "a terminal".
    const termOf = new Map();
    if (table || process.platform !== 'win32') {
      for (const t of terms) for (const s of claude.sessionForPids([t.pid], { table, all: true })) termOf.set(s.sessionId, t);
    }
    const tabsOf = shown('claude');
    sessions = claude.sessionSummaries().filter((x) => recOf.has(x.sessionId)).map((x) => {
      const r = recOf.get(x.sessionId), term = termOf.get(x.sessionId);
      const t = tabsOf.get(norm(x.name)) || (r.name ? tabsOf.get(norm(r.name)) : null);
      const inTerm = !!term || r.entrypoint === 'cli' || x.where === 'Terminal';
      return {
        ...x, kind: 'claude', active: !!t?.active, open: !!t, termPid: term?.pid || null, alias: r.name || '',
        last: Math.max(x.at || 0, r.updatedAt || 0),
        where: inTerm ? `${app} · terminal${term && terms.length > 1 ? ` (${term.name})` : ''}` : `${app} · panel`,
        inTerm,
      };
    });
  } catch { /* no sessions */ }

  // Codex: its threads from VS Code in this window's folders (the last two weeks).
  let threads = [];
  if (folders.length) {
    try {
      const tabsOf = shown('codex');
      const byThread = new Map(tabs.filter((t) => t.kind === 'codex' && t.thread).map((t) => ['codex:' + t.thread, t]));
      const live = new Set(codex.liveCodexThreads());
      threads = codex.threadSummaries({ days: 14, max: 8, keep: (m, w) => w === 'VS Code' && m.cwd && folders.some((d) => inFolder(m.cwd, d)) })
        .map((x) => {
          const t = byThread.get(x.sessionId) || tabsOf.get(norm(x.name));
          return { ...x, kind: 'codex', active: !!t?.active, open: !!t, last: x.at || 0, where: `${app} · panel` };
        })
        // Only open ones: in a tab, or one Codex is working in now (past ones: History).
        .filter((x) => x.open || live.has(x.sessionId.slice(6)));
    } catch { /* none */ }
  }

  // What you're looking at.
  let pick = null, sure = false;
  const one = (list) => (list.length === 1 ? list[0] : null);
  const newest = (list) => list.slice().sort((a, b) => b.last - a.last)[0] || null;
  if (focus?.kind === 'terminal' && focus.pid) {
    const here = sessions.filter((s) => s.termPid === focus.pid);
    pick = newest(here); sure = here.length === 1;
  } else if (focus?.kind === 'claude' && focus.label) {
    const named = sessions.filter((s) => !s.inTerm && [s.name, s.alias].some((n) => n && norm(n) === norm(focus.label)));
    pick = one(named) || newest(named); sure = named.length === 1;
  } else if (focus?.kind === 'codex') {
    const t = focus.thread && threads.find((x) => x.sessionId === 'codex:' + focus.thread);
    const named = t ? [t] : threads.filter((x) => focus.label && norm(x.name) === norm(focus.label));
    pick = one(named) || newest(named); sure = named.length === 1;
  } else if (focus?.kind === 'editor' && focus.uri) {
    pick = files.find((x) => x.uri === focus.uri) || null; sure = !!pick;
  }
  // A sidebar conversation (no tab) that changed after your last move the window saw.
  if (focus && since) {
    const later = newest([...sessions.filter((s) => !s.inTerm && !s.open), ...threads.filter((x) => !x.open)]
      .filter((x) => x.last > since + 1000));
    if (later && later !== pick) { pick = later; sure = false; }
  }
  if (!pick) pick = [...files, ...sessions, ...threads].find((x) => x.active) || null; // the active tab
  for (const x of [...files, ...sessions, ...threads]) {
    x.active = x === pick;
    delete x.last; delete x.inTerm; delete x.termPid; delete x.alias;
  }
  if (!pick) sure = false;
  for (const x of files) delete x.uri;

  const convo = (a, b) => (b.open - a.open) || (b.at - a.at);
  const items = [...files, ...sessions.sort(convo), ...threads.sort(convo)];
  const now = items.findIndex((x) => x.active);
  if (now > 0) items.unshift(...items.splice(now, 1));
  return { app, items, sure, focus: focus?.kind || null };
}

// Opens a picker entry: a Claude session id, "codex:<thread>" or a VS Code file.
// → { file } or { error }.
async function openEntry(id) {
  id = String(id);
  if (id.startsWith('vscode:')) {
    const c = choiceOf(id);
    const rec = c && records().find((r) => r.app === 'vscode' && r.sock === c.sock);
    if (!rec) return { error: 'That window is closed.' };
    const r = await ask(rec.sock, 8000, c.uri ? { type: 'capture', uri: c.uri } : { type: 'capture' });
    log(rec, r);
    if (r.error) return { error: r.error };
    if (r.kind === 'claude') return { error: 'That tab has nothing to read.' };
    return { file: docFile(r) };
  }
  const doc = id.startsWith('codex:') ? codex.docForThread(id.slice(6)) : claude.docForSession(id);
  return doc ? { file: doc.file } : { error: 'That one has no answers yet.' };
}

// ---------- who has focus ----------

const byNewest = (a, b) => (b.t || 0) - (a.t || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The records can be stale: a focus event comes late or never (Brave after the reader
// hides, kitty windows opened before the watcher). So at the moment of the key press,
// ask the apps with a socket directly. true / false, or null if it can't say (an older
// extension, or no answer in time).
async function liveFocus(r) {
  if (r.cdp) return gptApp.focused();
  if (!r.sock) return null;
  const a = await ask(r.sock, 700, { type: 'focus' });
  return typeof a?.focused === 'boolean' ? a.focused : null;
}

async function choose(all) {
  const apps = all.filter((r) => r.sock || r.cdp);
  for (let attempt = 0; attempt < 3; attempt++) {
    const live = await Promise.all(apps.map(liveFocus));
    const now = apps.filter((r, i) => live[i] === true).sort(byNewest)[0];
    if (now) return { rec: now, how: 'live' };
    // Apps that couldn't answer: trust their record.
    const unsure = apps.filter((r, i) => live[i] === null && r.focused).sort(byNewest)[0];
    if (unsure) return { rec: unsure, how: 'record' };
    // Everyone with a socket says no. kitty (no socket) is the fallback, but a window
    // that just got focus back may not know yet: look again shortly before settling.
    const kitty = all.find((r) => r.app === 'kitty' && r.focused);
    if (!kitty || !apps.length || attempt === 2) return { rec: kitty || null, how: kitty ? 'kitty' : 'none' };
    await sleep(250);
  }
  return { rec: null, how: 'none' };
}

function logLine(fields) {
  try {
    const f = path.join(CACHE, 'capture.log');
    const old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-199) : [];
    fs.writeFileSync(f, [...old, [new Date().toISOString().slice(0, 19), ...fields].join('  ')].join('\n') + '\n');
  } catch { /* ignore */ }
}

// ---------- main ----------

async function main(args) {
  const has = (f) => args.includes(f);
  const argVal = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
  const from = argVal('--from');
  const print = has('--print');

  const all = records();
  const name = argVal('--name');
  const chatgpt = argVal('--chatgpt');
  const claudeApp = argVal('--claude');
  const desk = chatgpt || claudeApp; // a chat from a desktop app, read in the browser
  let mine = all.filter((r) => r.app === from).sort(byNewest);
  if (mine.some((r) => r.name === name)) mine = mine.filter((r) => r.name === name);
  // A chat from the desktop app: any connected browser will do (the last one used).
  const { rec, how } = desk ? { rec: mine[0] || null, how: chatgpt ? 'chatgpt app' : 'claude app' }
    : from ? { rec: (await choose(mine)).rec || mine[0], how: 'from' } : await choose(all);
  if (rec && name) rec.name = name;
  if (!print) logLine(['PICK', rec ? `${rec.name || rec.app} (${how})` : 'nothing focused → picker']);

  if (!rec) return print ? console.log('Nothing focused that Glass Reader knows; would open the picker.') : claude.main(['--pick']);
  if (rec.app === 'kitty') return claude.main(['--last', '--pid', String(rec.pid), ...(print ? ['--print'] : [])]);

  // VS Code: offer everything the window has open (one thing: just open it).
  const ch = rec.app === 'vscode' && !desk ? await vscodeChoices(rec).catch(() => null) : null;
  if (ch) {
    if (print) { for (const x of ch.items) console.log(`${x.kind.padEnd(6)} ${x.name}  (${x.where})`); return; }
    if (!ch.items.length) return claude.main(['--pick']);
    if (ch.items.length > 1) {
      fs.mkdirSync(CACHE, { recursive: true });
      const list = path.join(CACHE, 'pick-list.json');
      fs.writeFileSync(list, JSON.stringify({ title: ch.app, items: ch.items }));
      const l = await claude.launch([`--pick-list=${list}`]);
      return l.ok ? undefined : claude.fail(`Glass Reader couldn't open: ${l.error}`);
    }
    const one = await openEntry(ch.items[0].sessionId);
    if (one.error) return claude.fail(`${ch.app}: ${one.error}`);
    const l = await claude.launch([one.file]);
    return l.ok ? undefined : claude.fail(`Glass Reader couldn't open: ${l.error}`);
  }

  if (!print) claude.launch(['--fetching']); // reader up at once, blank, while we fetch
  const want = desk && { id: desk === '-' ? '' : desk, title: argVal('--title') || '' };
  const r = rec.cdp
    ? await gptApp.capture()
    : desk
      ? await ask(rec.sock, 48000, { type: 'capture', ...(chatgpt ? { chatgpt: want } : { claude: want }) })
      : await ask(rec.sock, rec.app === 'browser' ? 23000 : 8000);
  log(rec, r);
  if (r.error) {
    if (print) return console.error(`${rec.name || rec.app}: ${r.error}`);
    // VS Code with nothing open: the Claude picker is a useful next step. Otherwise say
    // what went wrong and put the reader away, rather than showing something unrelated.
    if (rec.app === 'vscode' && /No file is open/.test(r.error)) return claude.main(['--pick']);
    claude.launch(['--hide']);
    return claude.fail(`${rec.name || rec.app}: ${r.error}`);
  }
  if (r.kind === 'claude') return claude.main(['--last', '--pid', r.pids.join(','), ...(print ? ['--print'] : [])]);

  const file = docFile(r);
  if (print) { console.log(file); return; }
  const l = await claude.launch([file]);
  if (!l.ok) return claude.fail(`Glass Reader couldn't open: ${l.error}`);
  console.log(`Opened "${r.title || path.basename(file)}" from ${rec.name || rec.app}.`);
}

module.exports = { writeDoc, absolutizeMarkdown, records, parseDiff, diffMarkdown, ask, choose, vscodeChoices, openEntry };

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => { claude.fail(String(err.stack || err)); });
}
