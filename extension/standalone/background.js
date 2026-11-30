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
  try { page = await captureFront(debug); } catch (e) { page = { error: String(e?.message || e) }; }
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
