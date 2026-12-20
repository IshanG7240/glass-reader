// End-to-end check of dist/glass-reader.user.js, offline: Electron serves made-up
// ChatGPT, Claude and Gemini conversations under the real hostnames, with each site's
// real security headers (CSP, Trusted Types, COEP), runs the userscript the way a
// userscript manager does, taps the tab on the right edge, and screenshots the result.
//
//   npm run build:ios && npm run test:ios      → screenshots in ios/test/out/

'use strict';
// Run with plain node, this is the driver: one Electron process per case (several
// offscreen windows in one process crash Electron on some GPUs).
if (!process.versions.electron) {
  const { spawnSync } = require('child_process');
  const F = require('./fixtures');
  const want = process.argv.slice(2);
  let failed = 0;
  for (const site of Object.keys(F.pages)) {
    for (const size of ['ipad', 'ipad-portrait', 'iphone']) {
      const name = `${site}-${size}`;
      if (want.length && !want.includes(name) && !want.some((o) => !/-(ipad|iphone|portrait)$/.test(o) && name.includes(o))) continue;
      const r = spawnSync(require('electron'), [__filename, name], { encoding: 'utf8', timeout: 90000 });
      const out = (r.stdout || '').split('\n').filter((l) => /^(ok|FAIL| {5})/.test(l));
      if (!out.some((l) => l.startsWith('ok'))) failed++;
      console.log(out.join('\n') || `FAIL ${name} (Electron exited: ${r.signal || r.status})`);
    }
  }
  console.log(failed ? `${failed} failed` : 'all passed', '· screenshots in ios/test/out/');
  process.exit(failed ? 1 : 0);
}
const { app, BrowserWindow, protocol } = require('electron');
const fs = require('fs');
const path = require('path');
const F = require('./fixtures');

const OUT = path.join(__dirname, 'out');
const SCRIPT = fs.readFileSync(path.join(__dirname, '..', '..', 'dist', 'glass-reader.user.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SIZES = { ipad: [1180, 820], 'ipad-portrait': [820, 1180], iphone: [390, 844] };
const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));

async function serve(req) {
  const u = new URL(req.url);
  const site = F.sites[u.hostname];
  if (!site) return new Response('offline', { status: 404 });
  const hit = site.routes.find((r) => r.match.test(u.pathname));
  if (!hit) return new Response('not found: ' + u.pathname, { status: 404 });
  const body = typeof hit.body === 'function' ? hit.body(u, (k) => req.headers.get(k)) : hit.body;
  if (body?.__status) return new Response('', { status: body.__status });
  if (Buffer.isBuffer(body)) return new Response(body, { headers: { 'content-type': 'image/png', 'cross-origin-resource-policy': site.corp || 'same-origin' } });
  const json = typeof body !== 'string';
  return new Response(json ? JSON.stringify(body) : body, {
    headers: { 'content-type': json ? 'application/json' : 'text/html; charset=utf-8', ...(json ? {} : site.headers) },
  });
}

async function run(name, url, [w, h]) {
  const win = new BrowserWindow({ width: w, height: h, show: false, webPreferences: { offscreen: true } });
  const errors = [];
  const js = (label, code) => win.webContents.executeJavaScript(`(async () => { try { return await (${code}); } catch (e) { return { __err: String(e.stack || e) }; } })()`)
    .then((r) => { if (r?.__err) throw new Error(`${label}: ${r.__err.slice(0, 300)}`); return r; });
  win.webContents.on('console-message', (e) => {
    const { level, message } = e;
    if (/^Loading the image 'data:/.test(message)) return; // Claude's page; the reader paints those (counted in imgs)
    if (level === 'error' || /Refused|TrustedHTML|Trusted Type|violat/i.test(message)) errors.push(message.slice(0, 300));
  });
  await win.loadURL(url);
  const ran = await win.webContents.executeJavaScript(`(() => { try {\n${SCRIPT}\n; return 'ok'; } catch (e) { return String(e.stack || e); } })()`);
  if (ran !== 'ok') errors.push('userscript threw: ' + ran.slice(0, 300));
  await sleep(1200);
  const shot = async (label) => fs.writeFileSync(path.join(OUT, `${name}-${label}.png`), (await win.webContents.capturePage()).toPNG());
  await shot('1-page');

  // Tap the glass tab on the right edge.
  // The window may come out smaller than asked (taller than the screen): tap where the tab really is.
  const [cw, ch] = await win.webContents.executeJavaScript('[innerWidth, innerHeight]');
  for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x: cw - 18, y: Math.round(ch / 2), button: 'left', clickCount: 1 });
  // Up to 20 s for the document (a busy computer is slow), then a moment to settle.
  for (const end = Date.now() + 20000; Date.now() < end;) {
    if (await js('wait', `!!document.querySelector('iframe[aria-label="Glass Reader"]')?.contentWindow.__gr?.st.doc`)) break;
    await sleep(200);
  }
  await sleep(1500);
  const state = await js('state', `(() => {
    const f = document.querySelector('iframe[aria-label="Glass Reader"]');
    const gr = f?.contentWindow.__gr;
    const doc = gr?.st.doc;
    const B = f?.contentDocument.body;
    return {
      shown: !!f && f.style.display !== 'none',
      title: doc?.title, blocks: doc?.blocks.length,
      turns: doc?.blocks.filter((b) => b.anchor?.startsWith('gr-turn')).length,
      head: doc?.blocks.find((b) => b.anchor?.startsWith('gr-turn'))?.text,
      text: f?.contentDocument.querySelector('.doc')?.textContent || '',
      count: doc && doc.blocks.reduce((m, b) => (m[b.type] = (m[b.type] || 0) + 1, m), {}),
      rows: [...(f?.contentDocument.querySelectorAll('.gr-ui [data-ui="row"]') || [])]
        .filter((r) => /^(01|02|Control group)$/.test(r.firstElementChild?.textContent.trim()))
        .map((r) => [...r.children].map((el) => {
          const { width, x, y } = el.getBoundingClientRect();
          return [width, x, y].map(Math.round);
        })),
      quiz: f ? f.contentDocument.querySelectorAll('.gr-ui input[type=radio]').length : 0,
      types: doc && Object.entries(doc.blocks.reduce((m, b) => (m[b.type] = (m[b.type] || 0) + 1, m), {})).map(([k, v]) => k + ':' + v).join(' '),
      math: f?.contentDocument.querySelectorAll('.katex').length,
      ui: f ? f.contentDocument.querySelectorAll('.doc .gr-ui').length : 0,
      imgs: f ? [...f.contentDocument.querySelectorAll('.doc img, .doc .pic')].filter((i) => i.matches('.pic') || (i.complete && i.naturalWidth)).length : 0,
      longest: doc ? Math.max(...doc.blocks.map((b) => (b.text || '').length)) : 0, // one giant paragraph = formatting lost
      raw: doc ? doc.blocks.filter((b) => b.type !== 'code' && /<\\/?[A-Za-z][\\w-]*[^>]*>/.test(b.text || '')).length : 0, // markup shown as text
      // template code, citation markers or Markdown syntax shown as text
      junk: doc ? doc.blocks.filter((b) => b.type !== 'code' && /\\{[@#/:][a-z]|[\\ue200-\\ue2ff]|【|^#{1,6}\\s|\\*\\*/.test(b.text || '')).map((b) => b.text.slice(0, 60)) : [],
      dump: doc ? doc.blocks.map((b) => b.type.padEnd(6) + (b.type === 'img' ? b.src.slice(0, 60) + ' ' + b.alt : b.type === 'ui' ? b.html : b.text)).join('\\n') : '',
      pos: gr?.st.pos, theme: B?.dataset.theme,
      fonts: f && [...f.contentDocument.fonts].filter((x) => x.status === 'loaded').length,
      toast: f?.contentDocument.querySelector('#toast')?.textContent,
      backdrop: f?.style.backdropFilter || f?.style.webkitBackdropFilter,
    };
  })()`);
  await shot('2-reader');
  fs.writeFileSync(path.join(OUT, `${name}.txt`), state.dump || ''); // what the reader made of it, block by block

  // Scroll to the top of the conversation, to see the earlier turns.
  await js('scroll', `document.querySelector('iframe[aria-label="Glass Reader"]').contentDocument.querySelector('.scroller')?.scrollTo(0, 0)`);
  await sleep(500);
  await shot('3-top');

  // A tap brings up the control bar.
  win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(w / 2), y: Math.round(h / 2) });
  await sleep(600);
  await shot('4-controls');

  // The chat's own cards near the end (a table in a card, a list of rows), when there are any.
  const cards = await js('cards', `(() => { const d = document.querySelector('iframe[aria-label="Glass Reader"]').contentDocument; const u = [...d.querySelectorAll('.gr-ui')].find((x) => /PURCHASE ORDER/.test(x.textContent)); u?.scrollIntoView({ block: 'start' }); return !!u; })()`);
  if (cards) { await sleep(500); await shot('5-cards'); }

  // Refresh: the page has moved on (its control set to 11); the reader shows that, and
  // stays where you were reading.
  if (F.live.cases[name.replace(/-(ipad(-portrait)?|iphone)$/, '')]?.refresh) {
    state.refresh = await js('refresh', `(async () => {
      const w = document.querySelector('iframe[aria-label="Glass Reader"]').contentWindow, d = w.document, sc = d.querySelector('.scroller');
      const k = document.getElementById('knob');
      k.setAttribute('aria-valuenow', '11');
      k.parentElement.querySelector('strong').textContent = '220';
      sc.scrollTo(0, 120);
      await new Promise((r) => setTimeout(r, 300));
      const at = sc.scrollTop;
      d.querySelector('#v-refresh').click();
      for (let i = 0; i < 60 && !/220/.test(d.querySelector('.doc').textContent); i++) await new Promise((r) => setTimeout(r, 150));
      await new Promise((r) => setTimeout(r, 400));
      const t = d.querySelector('.doc').textContent, now = d.querySelector('.scroller').scrollTop;
      return /220/.test(t) && t.includes('11 (1 to 12)') && !/140/.test(t) && Math.abs(now - at) < 40 ? 'ok' : 'shows ' + (/220/.test(t) ? 'the new' : 'the old') + ' value, moved ' + Math.round(now - at);
    })()`);
  }

  // Escape closes it; the tab comes back.
  await js('focus', `document.querySelector('iframe[aria-label="Glass Reader"]').contentWindow.focus()`);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await sleep(1300);
  state.closed = await js('closed', `document.querySelector('iframe[aria-label="Glass Reader"]').style.display === 'none'`);
  win.destroy();
  return { state, errors };
}

app.whenReady().then(async () => {
  protocol.handle('https', serve);
  fs.mkdirSync(OUT, { recursive: true });
  let failed = 0;
  for (const [site, url] of Object.entries(F.pages)) {
    for (const [size, dims] of Object.entries(SIZES)) {
      const name = `${site}-${size}`;
      if (only.length && !only.includes(name)) continue;
      const { state, errors } = await run(name, url, dims).catch((e) => ({ state: {}, errors: ['harness: ' + (e.stack || e).toString().slice(0, 400)] }));
      const want = F.expectTypes?.[site] || {};
      const typesOk = Object.entries(want).every(([t, n]) => (state.count?.[t] || 0) >= n);
      const bad = F.live.problems(site, state.text || '', { imgs: state.imgs, ui: state.ui });
      if (site === 'claude-now' && !/img +data:image\/gif[^\n]*Route\nimg +data:image\/png[^\n]*\np +.*Training map/.test(state.dump)) {
        bad.push('Expected the route photo, live chart and map notice in page order');
      }
      if (site === 'chatgpt-now') {
        const rows = state.rows || [];
        if (rows.length !== 3 || rows.slice(0, 2).some(([a,b]) => !b || a[0] > 60 || a[0] < 24 || b[1] - a[1] > 80 || a[2] !== b[2])) bad.push('Expected compact step markers beside the text');
        if (rows[2] && Math.abs(rows[2][0][0] - rows[2][1][0]) > 1) bad.push('Unequal comparison cells');
      }
      if (state.refresh && state.refresh !== 'ok') bad.push(`refresh: ${state.refresh}`);
      errors.push(...bad);
      const textOk = (F.expectText?.[site] || []).every((x) => (state.text || '').includes(x)) && (!F.expectHead?.[site] || state.head === F.expectHead[site]);
      delete state.dump;
      delete state.count;
      delete state.text;
      const ok = typesOk && textOk && state.shown && state.blocks > 5 && state.turns === F.expectTurns[site] && state.imgs >= (F.expectImages[site] || 0) && state.longest < 1500 && !state.raw && !state.junk.length && state.closed && !errors.length;
      if (!ok) failed++;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`, JSON.stringify(state));
      for (const e of errors) console.log('     ', e);
    }
  }
  app.exit(failed ? 1 : 0);
});
