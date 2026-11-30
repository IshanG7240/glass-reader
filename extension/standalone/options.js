// The options page: connects the extension to the desktop app, or disconnects it.
// What connecting needs is asked for here, on the click, and not at install.
const APP = { permissions: ['nativeMessaging', 'webNavigation'], origins: ['<all_urls>'] };
const $ = (id) => document.getElementById(id);

async function refresh() {
  let s = null;
  try { s = await chrome.runtime.sendMessage({ type: 'app-status' }); } catch { /* starting */ }
  if (!s) return;
  $('connect').hidden = s.granted && s.sites;
  $('disconnect').hidden = !s.granted;
  const [text, tone] = !s.granted ? ['', '']
    : !s.sites ? ['The browser is holding back access to sites. Click Connect to allow it.', 'bad']
    : s.connected ? ['Connected.', 'ok']
    : s.connecting ? ['Connecting…', '']
    : ['The app didn’t answer. Run its setup (see the README), then reload this page.', 'bad'];
  $('status').textContent = text;
  $('status').className = tone;
}

$('connect').onclick = async () => {
  try { await chrome.permissions.request(APP); } catch (e) { $('status').textContent = e.message; }
  refresh();
};
$('disconnect').onclick = async () => {
  await chrome.runtime.sendMessage({ type: 'app-disconnect' }).catch(() => {});
  await chrome.permissions.remove(APP).catch(() => {});
  refresh();
};
refresh();
setInterval(refresh, 1500);
