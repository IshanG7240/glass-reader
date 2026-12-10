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
function tabKind(tab) {
  const input = tab.input;
  if (input instanceof vscode.TabInputText) return input.uri.scheme === 'file' || input.uri.scheme === 'untitled' ? 'file' : 'other';
  if (input instanceof vscode.TabInputCustom) return input.uri.scheme === 'file' && READER_FILES.test(input.uri.fsPath) ? 'file' : 'other';
  if (input instanceof vscode.TabInputWebview) {
    if (/claude/i.test(input.viewType)) return 'claude';
    if (/chatgpt|codex|openai/i.test(input.viewType)) return 'codex';
    if (/preview/i.test(tab.label)) return 'preview';
  }
  return 'other';
}

// What this window has open, for the reader's chooser.
async function options() {
  const tabs = [];
  for (const { tab, active } of allTabs()) {
    const kind = tabKind(tab);
    if (kind === 'other') continue;
    const uri = tab.input?.uri;
    const file = uri?.scheme === 'file' ? uri.fsPath : null;
    tabs.push({ kind, label: tab.label, uri: uri ? uri.toString() : null, file, dirty: !!tab.isDirty, active });
  }
  const ed = vscode.window.activeTextEditor;
  const selection = ed && !ed.selection.isEmpty ? ed.document.uri.toString() : null;
  const terms = [];
  for (const t of vscode.window.terminals) {
    const pid = await Promise.race([t.processId, new Promise((r) => setTimeout(() => r(null), 300))]);
    if (pid) terms.push({ name: t.name, pid, active: t === vscode.window.activeTerminal });
  }
  return {
    kind: 'options', app: vscode.env.appName, host: process.pid, tabs, selection, terms,
    folders: (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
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
}

function deactivate() {
  try { server?.close(); } catch { /* ignore */ }
  for (const p of [SOCK, REC]) { try { fs.unlinkSync(p); } catch { /* ignore */ } }
}

module.exports = { activate, deactivate };
