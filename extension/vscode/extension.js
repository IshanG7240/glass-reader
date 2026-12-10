// Glass Reader for VS Code and Cursor.
//
// Lets the global Ctrl+Alt+C shortcut (bin/read-focused.js) read what you're looking
// at in the editor:
//   * records whether this window has focus in ~/.cache/glass-reader/focus/
//   * answers on a private Unix socket with the open file: the selection if you've
//     selected text, unsaved edits included; PDFs/EPUBs open as themselves; with no
//     editor open, the Claude Code session in the active terminal.
//   * lists what this window has open ({type:'options'}): its files, and the processes
//     (this extension host, the terminals) that Claude Code and Codex run under, so the
//     reader can offer every one of them; {type:'capture', uri} then reads one file.
//   * keeps track of where you were last: a file, a terminal, or a Claude Code or Codex
//     tab, so the reader can put that one first (see `focus` in options()).
// No network port is opened.

const vscode = require('vscode');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');

const DIR = path.join(os.homedir(), '.cache', 'glass-reader', 'focus');
const ID = `vscode-${process.pid}`;
const REC = path.join(DIR, ID + '.json');
// A Unix socket; on Windows a named pipe (only your user can write to it).
const SOCK = process.platform === 'win32'
  ? `\\\\.\\pipe\\glass-reader-${os.userInfo().username}-${ID}`
  : path.join(DIR, ID + '.sock');
const READER_FILES = /\.(pdf|epub|docx|md|markdown|html?|txt)$/i;

let server = null;

function record(focused) {
  const data = { app: 'vscode', name: vscode.env.appName, owner: process.pid, sock: SOCK, focused: !!focused, t: Date.now() / 1000 };
  try {
    fs.writeFileSync(REC + '.tmp', JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(REC + '.tmp', REC);
  } catch { /* ignore */ }
}

const allTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((tab) => ({ tab, active: g.isActive && tab.isActive })));
// The tab showing this file (by its uri as a string), if one does.
const tabFor = (uri) => allTabs().find(({ tab }) => (tab.input?.uri || tab.input?.modified)?.toString() === uri)?.tab || null;

// A tab's kind: a file, a Markdown preview, a Claude Code or Codex conversation, or something else.
// The editor-area views of the two extensions (from their package.json and code):
//   Claude Code  webview panel 'claudeVSCodePanel' (VS Code reports it as
//                'mainThreadWebview-claudeVSCodePanel'); 'claudePlanPreview' is a plan, not a chat
//   Codex        custom editor 'chatgpt.conversationEditor' on openai-codex://route/local/<thread>,
//                or webview panel 'chatgpt.panelView'
// Their sidebar views (claudeVSCodeSidebar[Secondary], chatgpt.sidebar[Secondary]View) are
// webview views of another extension: the API can't see them, open or focused.
function tabKind(tab) {
  const input = tab.input;
  if (input instanceof vscode.TabInputText) return input.uri.scheme === 'file' || input.uri.scheme === 'untitled' ? 'file' : 'other';
  if (input instanceof vscode.TabInputCustom) {
    if (input.uri.scheme === 'openai-codex' || /^chatgpt\./.test(input.viewType)) return 'codex';
    return input.uri.scheme === 'file' && READER_FILES.test(input.uri.fsPath) ? 'file' : 'other';
  }
  if (input instanceof vscode.TabInputWebview) {
    if (/claudePlanPreview/i.test(input.viewType)) return 'other';
    if (/claude/i.test(input.viewType)) return 'claude';
    if (/chatgpt|codex|openai/i.test(input.viewType)) return 'codex';
    if (/preview/i.test(tab.label)) return 'preview';
  }
  return 'other';
}
// The Codex thread a tab shows (openai-codex://route/local/<id>), if it says.
const threadOf = (tab) => {
  const u = tab.input?.uri;
  return u?.scheme === 'openai-codex' ? (u.path.match(/^\/?local\/([^/?#]+)/) || [])[1] || null : null;
};

// ---------- where you were last ----------
// VS Code doesn't tell an extension what has keyboard focus. What it does tell:
//   * the active tab of the active group changing (a file, a Claude Code or Codex tab)
//   * you moving the cursor or selecting in a text editor (keyboard or mouse)
//   * a terminal becoming the active one, being typed in for the first time, or running
//     a command (with shell integration)
// The most recent of these is where you probably are. Clicking into a terminal or a
// sidebar that was already showing fires nothing, so this can lag behind.
const seen = { editor: 0, terminal: 0, claude: 0, codex: 0, other: 0 };
const termSeen = new WeakMap(); // terminal → when it was last used
let lastTerm = null, lastTab = null;

function sawTerminal(t) {
  if (!t) return;
  lastTerm = t;
  seen.terminal = Date.now();
  termSeen.set(t, seen.terminal);
}
function sawTabs() {
  const t = vscode.window.tabGroups.activeTabGroup?.activeTab || null;
  if (t === lastTab) return;
  lastTab = t;
  if (!t) return;
  const k = tabKind(t);
  seen[k === 'file' || k === 'preview' ? 'editor' : k] = Date.now();
}
function sawSelection(e) {
  const { Keyboard, Mouse } = vscode.TextEditorSelectionChangeKind;
  if (e.kind !== Keyboard && e.kind !== Mouse) return; // moved by code, not by you
  if (!['file', 'untitled'].includes(e.textEditor.document.uri.scheme)) return; // output, diff panes, …
  seen.editor = Date.now();
}

// → { kind: 'editor'|'terminal'|'claude'|'codex'|'unknown', since, age, … }
async function focusNow() {
  const tab = vscode.window.tabGroups.activeTabGroup?.activeTab || null;
  let [kind, since] = Object.entries(seen).sort((a, b) => b[1] - a[1])[0];
  if (!since) { // nothing seen since startup: go by what is showing
    const k = tab ? tabKind(tab) : 'other';
    kind = k === 'file' || k === 'preview' ? 'editor' : k;
  }
  const out = { kind: kind === 'other' ? 'unknown' : kind, since, age: since ? Date.now() - since : null };
  if (kind === 'terminal') {
    const t = lastTerm && vscode.window.terminals.includes(lastTerm) ? lastTerm : vscode.window.activeTerminal;
    if (t) { out.term = t.name; out.pid = await pidOf(t); }
  } else if (tab && tabKind(tab) === (kind === 'editor' ? 'file' : kind)) {
    out.label = tab.label;
    if (tab.input?.uri) out.uri = tab.input.uri.toString();
    if (kind === 'codex') out.thread = threadOf(tab);
  }
  return out;
}

const pidOf = (t) => Promise.race([t.processId, new Promise((r) => setTimeout(() => r(null), 300))]).catch(() => null);

// What this window has open, for the reader's chooser.
async function options() {
  const tabs = [];
  for (const g of vscode.window.tabGroups.all) {
    for (const tab of g.tabs) {
      const kind = tabKind(tab);
      if (kind === 'other') continue;
      const uri = tab.input?.uri;
      const file = uri?.scheme === 'file' ? uri.fsPath : null;
      tabs.push({
        kind, label: tab.label, uri: uri ? uri.toString() : null, file, dirty: !!tab.isDirty,
        active: g.isActive && tab.isActive, shown: tab.isActive, group: g.viewColumn,
        ...(kind === 'codex' ? { thread: threadOf(tab) } : {}),
      });
    }
  }
  const groups = vscode.window.tabGroups.all.map((g) => ({
    column: g.viewColumn, active: g.isActive, tabs: g.tabs.length,
    shows: g.activeTab ? { kind: tabKind(g.activeTab), label: g.activeTab.label } : null,
  }));
  const ed = vscode.window.activeTextEditor;
  const selection = ed && !ed.selection.isEmpty ? ed.document.uri.toString() : null;
  const terms = [];
  for (const t of vscode.window.terminals) {
    const pid = await pidOf(t);
    if (pid) terms.push({ name: t.name, pid, active: t === vscode.window.activeTerminal, last: termSeen.get(t) || 0 });
  }
  return {
    kind: 'options', app: vscode.env.appName, host: process.pid, tabs, groups, selection, terms,
    folders: (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
    focus: await focusNow(), recent: { ...seen }, now: Date.now(), windowFocused: vscode.window.state.focused,
  };
}

async function capture(want = null) {
  const tab = want ? tabFor(want) : vscode.window.tabGroups.activeTabGroup.activeTab;
  if (want && !tab) {
    // Not in a tab (any more): read the document itself if VS Code has it.
    let doc;
    try { doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(want)); } catch { return { error: 'That file isn’t open any more.' }; }
    return docReply(doc, null);
  }
  const input = tab?.input;

  // PDFs, images and other files shown by a custom viewer: open the file itself.
  if (input instanceof vscode.TabInputCustom && input.uri.scheme === 'file' && READER_FILES.test(input.uri.fsPath)) {
    return { kind: 'file', file: input.uri.fsPath, title: path.basename(input.uri.fsPath) };
  }

  let doc = null, editor = vscode.window.activeTextEditor;
  if (input instanceof vscode.TabInputText) doc = editor?.document.uri.toString() === input.uri.toString() ? editor.document : await vscode.workspace.openTextDocument(input.uri);
  else if (want) return { error: 'Glass Reader can’t read that tab.' };
  else if (input instanceof vscode.TabInputWebview && /preview/i.test(tab.label)) {
    // Markdown preview: read the Markdown it shows.
    const name = tab.label.replace(/^\s*(Open\s+)?Preview\s+/i, '').replace(/^\[|\]$/g, '').trim();
    doc = vscode.workspace.textDocuments.find((d) => d.languageId === 'markdown' && path.basename(d.fileName) === name) || null;
    editor = null;
  } else if (editor) doc = editor.document;

  if (!doc) {
    const term = vscode.window.activeTerminal;
    const pid = term && await term.processId;
    if (pid) return { kind: 'claude', pids: [pid] };
    return { error: 'No file is open.' };
  }
  return docReply(doc, editor);
}

function docReply(doc, editor) {
  const sel = editor && editor.document === doc ? editor.selection : null;
  const selection = !!(sel && !sel.isEmpty);
  const content = selection ? doc.getText(sel) : doc.getText();
  const file = doc.uri.scheme === 'file' ? doc.uri.fsPath : null;
  const lang = doc.languageId;
  const kind = lang === 'markdown' ? 'markdown' : lang === 'html' ? 'html' : lang === 'plaintext' ? 'text' : 'code';
  const title = path.basename(doc.fileName) + (selection ? ' (selection)' : '');
  return { kind, lang, title, content, file, dirty: doc.isDirty, selection, base: file ? path.dirname(file) : undefined };
}

function activate(context) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  try { fs.unlinkSync(SOCK); } catch { /* not there */ }
  server = net.createServer((c) => {
    let buf = '';
    c.on('data', async (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      let r, req = {};
      try { req = JSON.parse(buf.split('\n')[0]); } catch { /* treat as capture */ }
      if (req.type === 'focus') return c.end(JSON.stringify({ focused: vscode.window.state.focused }));
      try { r = req.type === 'options' ? await options() : await capture(typeof req.uri === 'string' ? req.uri : null); } catch (e) { r = { error: String(e?.message || e) }; }
      c.end(JSON.stringify(r));
    });
    c.on('error', () => {});
  });
  const old = process.umask(0o177); // socket usable by you only
  server.listen(SOCK, () => { process.umask(old); record(vscode.window.state.focused); });

  context.subscriptions.push(vscode.window.onDidChangeWindowState((s) => record(s.focused)));

  // Where you were last (see focusNow). Some events are newer than engine 1.80: only if there.
  const w = vscode.window;
  lastTab = w.tabGroups.activeTabGroup?.activeTab || null;
  lastTerm = w.activeTerminal || null;
  context.subscriptions.push(
    w.tabGroups.onDidChangeTabs(sawTabs),
    w.tabGroups.onDidChangeTabGroups(sawTabs),
    w.onDidChangeTextEditorSelection(sawSelection),
    w.onDidChangeActiveTerminal(sawTerminal),
    w.onDidCloseTerminal((t) => { if (t === lastTerm) lastTerm = null; }),
  );
  if (w.onDidChangeTerminalState) context.subscriptions.push(w.onDidChangeTerminalState(sawTerminal)); // 1.71+: first typed into
  if (w.onDidStartTerminalShellExecution) context.subscriptions.push(w.onDidStartTerminalShellExecution((e) => sawTerminal(e.terminal))); // 1.93+
}

function deactivate() {
  try { server?.close(); } catch { /* ignore */ }
  for (const p of [SOCK, REC]) { try { fs.unlinkSync(p); } catch { /* ignore */ } }
}

module.exports = { activate, deactivate };
