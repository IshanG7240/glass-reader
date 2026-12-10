// Glass Reader, the browser extension (Chrome, Edge, Brave and other Chromium browsers).
//
// By itself, it needs no desktop app: its toolbar button, or Alt+Shift+R, lays the reader
// over the page you're on, with that page in it. For that it asks for as little as it
// can: "activeTab" (the tab you clicked it on, until you leave that page), "scripting"
// (to run the reader there) and "storage" (your reader settings and notes, one copy for
// every site).
//
// Connected to the desktop app (its options page; the extra permissions are asked for
// then), it also answers the app's Ctrl+Alt+C with the page you're looking at. It talks
// to bin/browser-host.js on this computer, by native messaging. Nothing is sent
// anywhere else.
//
// scripts/build-extension.js appends the capture code, extension/browser/background.js.

chrome.action.onClicked.addListener((tab) => openIn(tab));

// Puts the reader in the tab (once per page load), then shows or hides it. The reader
// asks for the page itself (below) once it's up, showing that it's working meanwhile.
async function openIn(tab) {
  const target = { tabId: tab.id };
  try {
    const [{ result: there } = {}] = await chrome.scripting.executeScript({ target, func: () => typeof window.__glassReaderToggle === 'function' });
    if (!there) await chrome.scripting.executeScript({ target, files: ['reader.js'] });
    await chrome.scripting.executeScript({ target, func: () => window.__glassReaderToggle() });
  } catch (e) {
    // chrome:// pages, the Web Store, the PDF viewer and other extensions' pages are
    // closed to every extension.
    console.warn('Glass Reader:', e?.message || e);
    flash(tab.id, /^https?:/.test(tab.url || '') || !tab.url
      ? 'Glass Reader can’t run on this page (still loading, or the browser keeps it closed to extensions).'
      : 'Glass Reader reads web pages; this one is closed to extensions.');
  }
}

// A short "!" on the button, with the reason as its tooltip.
function flash(tabId, why) {
  chrome.action.setBadgeBackgroundColor({ color: '#8b5cf6', tabId }).catch(() => {});
  chrome.action.setBadgeText({ text: '!', tabId }).catch(() => {});
  chrome.action.setTitle({ title: why, tabId }).catch(() => {});
  setTimeout(() => {
    chrome.action.setBadgeText({ text: '', tabId }).catch(() => {});
    chrome.action.setTitle({ title: '', tabId }).catch(() => {}); // back to the default
  }, 6000);
}

// The reader in the tab asks for the page: on opening, and on C to read it again.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type !== 'capture' || !sender.tab) return false;
  const t0 = Date.now(), debug = {};
  captureTab({ ...sender.tab, url: sender.tab.url || sender.url }, debug)
    .catch((e) => ({ error: String(e?.message || e) }))
    .then((page) => {
      page = page || { error: 'Nothing to read on this tab.' };
      if (page.error && /Cannot access|permission/i.test(page.error)) page.error = 'Click the Glass Reader button again to read this page (the browser asks for that each time you change pages).';
      page.debug = { v: chrome.runtime.getManifest().version, ...debug, ms: Date.now() - t0 };
      reply(page);
    });
  return true; // answering later
});

// ---------- the desktop app (only once connected on the options page) ----------

const HOST = 'com.glassreader.host';
let port = null, since = 0;

const granted = () => chrome.permissions.contains({ permissions: ['nativeMessaging'] });

async function connect() {
  if (port || !(await granted()) || port) return;
  if (!chrome.runtime.connectNative) { chrome.runtime.reload(); return; } // just granted, not here yet
  let p;
  try { p = chrome.runtime.connectNative(HOST); } catch { return; }
  port = p;
  since = Date.now();
  p.onMessage.addListener(onApp);
  p.onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // the app isn't set up yet, or the helper exited
    if (port !== p) return;
    port = null;
    setTimeout(connect, 10000);
  });
  p.postMessage({ type: 'hello', name: browserName() });
  reportFocus();
}

function disconnect() {
  const p = port;
  port = null;
  p?.disconnect();
}

function browserName() {
  if (navigator.brave) return 'Brave';
  const brands = (navigator.userAgentData?.brands || []).map((b) => b.brand).join(' ');
  return [['Brave', 'Brave'], ['Edge', 'Edge'], ['Google Chrome', 'Chrome'], ['Chromium', 'Chromium']].find(([k]) => brands.includes(k))?.[1];
}

async function windowFocused(filter) {
  try { return !!(await chrome.windows.getLastFocused(filter)).focused; } catch { return false; } // no windows
}

async function reportFocus() {
  const focused = await windowFocused();
  port?.postMessage({ type: 'focus', focused });
}

async function onApp(msg) {
  if (msg?.type === 'focus?') {
    const focused = await windowFocused({ windowTypes: ['normal'] });
    port?.postMessage({ type: 'focusState', id: msg.id, focused });
    return;
  }
  if (msg?.type !== 'capture') return;
  port?.postMessage({ type: 'ack', id: msg.id });
  const t0 = Date.now(), debug = {};
  let page;
  try { page = msg.chatgpt ? await captureChatGPT(msg.chatgpt, debug) : msg.claude ? await captureClaudeChat(msg.claude, debug) : await captureFront(debug); } catch (e) { page = { error: String(e?.message || e) }; }
  if (page.error && /Cannot access|permission/i.test(page.error)) page.error = 'Glass Reader isn’t allowed on this site. Allow it on all sites on the browser’s extensions page.';
  page.debug = { v: chrome.runtime.getManifest().version, ...debug, ...(page.dbg || {}), ms: Date.now() - t0, chars: page.text ?? (page.content || page.diff || '').length };
  delete page.dbg;
  port?.postMessage({ type: 'page', id: msg.id, page });
}

async function captureFront(debug = {}) {
  // The last focused *normal* window: a popup, DevTools or installed-app window can
  // count as "last focused" too, and its tab would be some older page.
  let tab = null;
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
  } catch { /* no normal window */ }
  if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return captureTab(tab, debug);
}

// A chat open in the ChatGPT desktop app ({ id, title } from the app's own records): read
// from chatgpt.com with this browser's sign-in. A tab already showing it is read as it is;
// otherwise a tab opens in the background for it and closes again.
async function captureChatGPT(want, debug = {}) {
  const GPT = /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//;
  let id = String(want?.id || '').replace(/[^\w-]/g, '');
  const open = (await chrome.tabs.query({})).filter((t) => GPT.test(t.url || ''));
  const there = id && open.find((t) => new URL(t.url).pathname.includes(id));
  debug.chatgpt = id ? 'by id' : 'by title';
  if (there) return captureTab(there, debug);
  const ready = async (tabId) => {
    for (const end = Date.now() + 20000; Date.now() < end;) {
      const t = await chrome.tabs.get(tabId);
      if (t.status === 'complete' && GPT.test(t.url || '')) return t;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('chatgpt.com took too long to load.');
  };
  const tab = await chrome.tabs.create({ url: id ? `https://chatgpt.com/c/${id}` : 'https://chatgpt.com/', active: false });
  try {
    let t = await ready(tab.id);
    if (!id) {
      // Only its title is known (an older desktop app): look it up among your chats.
      const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, args: [String(want?.title || '')], func: chatByTitle });
      id = r?.result?.id || '';
      if (!id) return { error: r?.result?.error || `No ChatGPT chat called “${want?.title}” in this browser’s ChatGPT account.` };
      await chrome.tabs.update(tab.id, { url: `https://chatgpt.com/c/${id}` });
      await new Promise((r2) => setTimeout(r2, 300));
      t = await ready(tab.id);
    }
    const page = await captureTab(t, debug);
    if (!page.error && page.chat !== 'ChatGPT') return { error: 'ChatGPT didn’t send that chat here. Is this browser signed in to ChatGPT with the same account as the app?' };
    return page;
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// Runs in a chatgpt.com tab: the newest of your chats with this title. → { id } or { error }
async function chatByTitle(title) {
  const norm = (x) => String(x || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const want = norm(title);
  if (!want) return { error: 'The ChatGPT app didn’t say which chat is open.' };
  let sess = null;
  try { sess = await (await fetch('/api/auth/session', { credentials: 'include' })).json(); } catch { /* signed out */ }
  if (!sess?.accessToken) return { error: 'Sign in to ChatGPT in this browser to read chats from the ChatGPT app.' };
  const headers = { Authorization: `Bearer ${sess.accessToken}` };
  for (let offset = 0; offset < 400; offset += 100) {
    const r = await fetch(`/backend-api/conversations?offset=${offset}&limit=100&order=updated`, { credentials: 'include', headers });
    if (!r.ok) return { error: `ChatGPT didn’t list your chats (${r.status}).` };
    const items = (await r.json())?.items || [];
    const hit = items.find((c) => norm(c.title) === want);
    if (hit?.id) return { id: hit.id };
    if (items.length < 100) break;
  }
  return null;
}

// A chat open in the Claude desktop app ({ id, title } from its window): read from
// claude.ai with this browser's sign-in, like captureChatGPT. A tab already showing it is
// read as it is; otherwise a tab opens in the background for it and closes again.
async function captureClaudeChat(want, debug = {}) {
  const CLD = /^https:\/\/claude\.ai\//;
  let id = String(want?.id || '').toLowerCase().replace(/[^0-9a-f-]/g, '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) id = '';
  const title = String(want?.title || '').replace(/\s*[-|·]\s*Claude$/i, '').trim();
  const open = (await chrome.tabs.query({})).filter((t) => CLD.test(t.url || ''));
  debug.claude = id ? 'by id' : 'by title';
  const there = id && open.find((t) => new URL(t.url).pathname.startsWith(`/chat/${id}`));
  if (there) return captureTab(there, debug);
  const ready = async (tabId) => {
    for (const end = Date.now() + 20000; Date.now() < end;) {
      const t = await chrome.tabs.get(tabId);
      if (t.status === 'complete' && CLD.test(t.url || '')) return t;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('claude.ai took too long to load.');
  };
  const tab = await chrome.tabs.create({ url: id ? `https://claude.ai/chat/${id}` : 'https://claude.ai/new', active: false });
  try {
    let t = await ready(tab.id);
    // Signed in, and (by id) the chat is this account's; (by title) find its id.
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, args: [id, title], func: claudeChatLookup });
    const found = r?.result || {};
    if (found.error) return { error: found.error };
    if (!id) {
      id = found.id || '';
      if (!id) return { error: `No Claude chat called “${title}” in this browser’s Claude account. Is it signed in to the same account as the Claude app?` };
      await chrome.tabs.update(tab.id, { url: `https://claude.ai/chat/${id}` });
      await new Promise((r2) => setTimeout(r2, 300));
      t = await ready(tab.id);
    }
    const page = await captureTab(t, debug);
    if (!page.error && (page.chat !== 'Claude' || typeof page.dbg?.api !== 'number')) return { error: 'Claude didn’t send that chat here. Is this browser signed in to Claude with the same account as the app?' };
    return page;
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// Runs in a claude.ai tab. With an id: is that chat this account's? With only a title:
// the newest of your chats with that title. → { id } or { error } (or {} when not found)
async function claudeChatLookup(id, title) {
  const norm = (x) => String(x || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const want = norm(title);
  if (!id && !want) return { error: 'The Claude app didn’t say which chat is open.' };
  const get = async (u) => { try { const r = await fetch(u, { credentials: 'include' }); return { status: r.status, j: r.ok ? await r.json() : null }; } catch { return { status: 0 }; } };
  const o = await get('/api/organizations');
  if (o.status === 401 || o.status === 403 || (o.j && !Array.isArray(o.j))) return { error: 'Sign in to Claude in this browser to read chats from the Claude app.' };
  if (!o.j) return { error: `Claude didn’t answer (${o.status || 'offline'}).` };
  // The organization the site uses first (as extract() does), then any other with chats.
  const last = (document.cookie.match(/(?:^|;\s*)lastActiveOrg=([0-9a-f-]{36})/) || [])[1];
  const orgs = o.j.filter((x) => x?.uuid && (!x.capabilities || x.capabilities.includes('chat'))).map((x) => x.uuid);
  orgs.sort((a, b) => (b === last) - (a === last));
  if (!orgs.length) return { error: 'Sign in to Claude in this browser to read chats from the Claude app.' };
  if (id) {
    for (const org of orgs) if ((await get(`/api/organizations/${org}/chat_conversations/${id}`)).j) return { id };
    return { error: 'That chat isn’t in this browser’s Claude account. Is it signed in to Claude with the same account as the app?' };
  }
  let best = null;
  for (const org of orgs) {
    for (let offset = 0; offset < 500; offset += 100) {
      const l = await get(`/api/organizations/${org}/chat_conversations?limit=100&offset=${offset}`);
      if (!l.j) { if (offset === 0 && org === orgs[0]) return { error: `Claude didn’t list your chats (${l.status}).` }; break; }
      const items = Array.isArray(l.j) ? l.j : (l.j.data || l.j.conversations || []);
      for (const c of items) {
        if (c?.uuid && norm(c.name) === want && (!best || String(c.updated_at || '') > String(best.updated_at || ''))) best = c;
      }
      if (items.length < 100) break;
    }
    if (best) break;
  }
  return best ? { id: best.uuid } : {};
}

chrome.windows.onFocusChanged.addListener((id) => {
  connect();
  port?.postMessage({ type: 'focus', focused: id !== chrome.windows.WINDOW_ID_NONE });
});
chrome.permissions.onAdded.addListener(() => { connect(); });
chrome.permissions.onRemoved.addListener(async () => { if (!(await granted())) disconnect(); });
chrome.runtime.onStartup.addListener(() => { connect(); });
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install' && !(await granted())) chrome.runtime.openOptionsPage();
  connect();
});
connect();

// The options page. (Only it: content scripts run in pages.)
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!/^app-/.test(msg?.type || '') || !sender.url?.startsWith(chrome.runtime.getURL('options.html'))) return false;
  (async () => {
    if (msg.type === 'app-disconnect') { disconnect(); return {}; }
    await connect();
    const age = Date.now() - since; // with no helper, the browser ends the connection at once
    return {
      granted: await granted(),
      sites: await chrome.permissions.contains({ origins: ['<all_urls>'] }),
      connected: !!port && age > 1000,
      connecting: !!port && age <= 1000,
    };
  })().then(reply);
  return true; // answering later
});
