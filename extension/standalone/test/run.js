// End-to-end check of the standalone extension (dist/glass-reader-extension/) in real
// Google Chrome, offline. A local proxy answers for chatgpt.com, claude.ai,
// gemini.google.com and a blog with made-up pages and each site's security headers
// (ios/test/fixtures.js), Chrome loads the extension, the toolbar button's handler runs
// on each page, and the result is checked and screenshotted.
//
//   npm run build:extension && npm run test:extension   → screenshots in extension/standalone/test/out/
//
// The test copy of the extension also gets <all_urls>: activeTab is granted by a real
// click on the button, which a test can't make.

'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const F = require('../../../ios/test/fixtures');

const ROOT = path.join(__dirname, '..', '..', '..');
const OUT = path.join(__dirname, 'out');
const CHROME = process.env.CHROME || ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser']
  .find((b) => { try { execFileSync('which', [b], { stdio: 'ignore' }); return true; } catch { return false; } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const want = process.argv.slice(2);

// ---------- a blog post, for the "any page" path (Readability) ----------

const ARTICLE = `<!doctype html><html><head><meta charset="utf-8"><title>Why eigenvectors matter — The Linear Blog</title></head><body>
<nav><a href="/">Home</a> <a href="/about">About</a> <a href="/subscribe">Subscribe</a></nav>
<header><p>The Linear Blog</p></header>
<main><article><h1>Why eigenvectors matter</h1><p class="byline">By A. Writer</p>
${Array.from({ length: 6 }, (_, i) => `<h2>Section ${i + 1}</h2>
<p>A matrix acts on vectors by stretching, rotating and shearing them. An eigenvector is a direction the matrix only stretches, and the stretch is its eigenvalue. Most directions get knocked off their line; eigenvectors stay on theirs, which is why they describe what a matrix does over and over.</p>
<p>Power iteration multiplies a vector by the matrix again and again; whatever it started as, it turns toward the eigenvector with the largest eigenvalue. That one fact explains PageRank, principal components, and why some dynamical systems settle down while others blow up.</p>
<ul><li>Stretch along one direction</li><li>Shrink along another</li></ul>`).join('\n')}
</article></main><footer><p>© The Linear Blog</p></footer></body></html>`;

const SITES = {
  ...F.sites,
  'linear.example': {
    headers: { 'content-security-policy': "default-src 'self'; img-src 'self'; style-src 'self'" },
    routes: [{ match: /^\/posts\//, body: ARTICLE }],
  },
};
const PAGES = { ...F.pages, article: 'https://linear.example/posts/eigenvectors' };
const EXPECT = { ...F.expectTurns, article: 0 };

// ---------- the sites, behind a proxy ----------

function certificate(dir) {
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=test'], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

function sites(tls) {
  const site = https.createServer(tls, (req, res) => {
    const host = (req.headers.host || '').split(':')[0];
    const s = SITES[host];
    const u = new URL(req.url, `https://${host}`);
    const hit = s?.routes.find((r) => r.match.test(u.pathname));
    if (!hit) { res.writeHead(404).end('not found'); return; }
    const body = typeof hit.body === 'function' ? hit.body(u, (k) => req.headers[k.toLowerCase()]) : hit.body;
    if (body?.__status) { res.writeHead(body.__status).end(); return; }
    if (Buffer.isBuffer(body)) { res.writeHead(200, { 'content-type': 'image/png', 'cross-origin-resource-policy': s.corp || 'same-origin' }).end(body); return; }
    const json = typeof body !== 'string';
    res.writeHead(200, { 'content-type': json ? 'application/json' : 'text/html; charset=utf-8', ...(json ? {} : s.headers) });
    res.end(json ? JSON.stringify(body) : body);
  });
  // Chrome sends everything through this proxy; every CONNECT goes to the server above.
  const proxy = http.createServer((req, res) => res.writeHead(404).end());
  proxy.on('connect', (req, sock) => {
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    site.emit('connection', sock);
  });
  return new Promise((r) => proxy.listen(0, '127.0.0.1', () => r(proxy)));
}

// ---------- Chrome, over the DevTools protocol (a pipe) ----------

function chrome(profile, proxyPort) {
  const p = spawn(CHROME, [
    '--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    `--user-data-dir=${profile}`, `--proxy-server=http://127.0.0.1:${proxyPort}`, '--proxy-bypass-list=<-loopback>',
    '--ignore-certificate-errors', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--window-size=1280,860', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let id = 0, buf = '';
  const waiting = new Map(), listeners = [];
  p.stdio[4].on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\0')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(`${w.method}: ${m.error.message}`)) : w.ok(m.result); }
      else listeners.forEach((l) => l(m));
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    const n = ++id;
    waiting.set(n, { ok, no, method });
    p.stdio[3].write(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
  });
  return { send, on: (l) => listeners.push(l), kill: () => p.kill() };
}

// Runs code in a session and returns its value (awaiting promises).
const evaluate = async (c, sessionId, expression) => {
  const r = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};

// A local mock of the host editor. Exercise trusted keyboard events in the
// reader iframe and the actual refresh path without sending anything online.
async function followUpTest(c, session, name) {
  const run = (js) => evaluate(c, session, `(() => {
    const d = document.querySelector('iframe[aria-label="Glass Reader"]').contentDocument;
    const input = d.querySelector('#next-prompt'), ask = d.querySelector('#v-ask');
    const editor = document.querySelector('#fixture-editor')?.querySelector('[contenteditable]');
    ${js}
  })()`);
  const enter = () => c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, session);
  if (name.includes('share')) {
    if (!await run('return ask.hidden')) throw Error('shared conversation was writable');
    return;
  }
  const gpt = name === 'chatgpt-now', gem = name === 'gemini';
  await run(`
    if (!ask || ask.hidden) throw Error('missing Ask button');
    const form = document.createElement('form');
    form.id = 'fixture-editor';
    const field = document.createElement('div');
    field.contentEditable = 'true';
    if (${gpt}) {
      if (!location.pathname.startsWith('/g/g-p-demo-project/c/')) throw Error('expected a project');
      form.dataset.type = 'unified-composer';
      field.setAttribute('role', 'textbox');
      field.setAttribute('contenteditable', 'plaintext-only');
      const mirror = document.createElement('textarea');
      mirror.id = 'prompt-textarea';
      mirror.style.opacity = '0';
      const search = document.createElement('textarea');
      search.value = 'unrelated search';
      search.id = 'fixture-search';
      document.body.append(search, mirror);
    } else field.className = 'ProseMirror';
    field.textContent = 'existing draft';
    const button = document.createElement('button');
    button.type = 'button';
    if (${gpt}) button.dataset.testid = 'send-button'; else button.setAttribute('aria-label','Send message');
    button.disabled = true;
    field.oninput = () => { button.disabled = false; };
    if (${gem}) {
      const wrapper = document.createElement('rich-textarea');
      wrapper.append(field);
      form.append(wrapper, button);
    } else form.append(field,button);
    document.body.append(form);
    button.onclick = () => {
      form.dataset.count = String(1 + Number(form.dataset.count || 0));
      form.dataset.sent = field.innerText.trim();
      field.textContent = '';
      const user = document.createElement(${gem} ? 'user-query' : 'div'), answer = document.createElement(${gem} ? 'model-response' : 'div');
      user.setAttribute(${gpt} ? 'data-user-message-bubble' : 'data-testid', 'user-message');
      answer.setAttribute(${gpt} ? 'data-markdown-text-style' : 'data-is-streaming', ${gpt} ? 'assistant-message' : 'false');
      user.textContent = form.dataset.sent;
      answer.textContent = 'Here is the next answer from the offline test.';
      document.querySelector('main').append(user, answer);
    };
    d.defaultView.focus();
  `);
  await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: '/', code: 'Slash', windowsVirtualKeyCode: 191 }, session);
  if (!await run("return d.activeElement === input && !d.querySelector('#follow-up').hidden")) throw Error('Ask shortcut did not focus the prompt');
  const prompt = gem ? 'Another example, please.\nUse a table.' : 'Please continue with another example.';
  await c.send('Input.insertText', { text: prompt }, session);
  if (gpt) {
    const top = await run("return d.querySelector('.scroller').scrollTop");
    for (const target of ['#next-prompt', '#send-prompt']) {
      await run(`d.querySelector('${target}').focus()`);
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, session);
      if (!await run("return d.querySelector('#follow-up').hidden && d.activeElement === d.querySelector('#stage') && ask.getAttribute('aria-expanded') === 'false'")) throw Error('Escape did not return focus to reading');
      if (await run("return d.querySelector('.scroller').scrollTop") !== top) throw Error('Escape moved the reading position');
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: '/', code: 'Slash', windowsVirtualKeyCode: 191 }, session);
      if (await run("return d.activeElement === input && input.value") !== prompt) throw Error('Ask lost the draft');
    }
    await enter();
    if (!await run("return d.querySelector('#follow-up [role=status]').textContent.includes('finish')")) throw Error('sent while streaming');
    await run("document.querySelector('[aria-label^=Stop]').remove()");
  }
  await enter();
  if (!await run("return editor.textContent === 'existing draft' && d.querySelector('#follow-up [role=status]').textContent.includes('already')")) throw Error('draft protection failed');
  await run("editor.textContent = ''; input.focus()");
  if (gem) {
    const point = await run("const b = d.querySelector('#send-prompt').getBoundingClientRect(); return {x:b.x+b.width/2,y:b.y+b.height/2}");
    for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, session);
  } else await enter();
  // Read and select a passage while the response is being fetched.
  await sleep(450);
  if (gpt) await run(`
    const sc = d.querySelector('.scroller');
    sc.scrollTop = 90;
    const passage = [...d.querySelectorAll('.doc p')].find((p) => p.textContent.includes('Give each system'));
    d.getSelection().selectAllChildren(passage);
    window.reading = { sc, top: sc.scrollTop, text: d.getSelection().toString(), focused: d.activeElement };
  `);
  for (let i = 0; i < 50; i++) {
    await sleep(200);
    if (await run("return d.querySelector('.doc').textContent.includes('next answer from the offline test')")) break;
  }
  if (gpt) {
    const issue = await run(`
      if (document.querySelector('#fixture-search').value !== 'unrelated search' || document.querySelector('#prompt-textarea').value) return 'typed into unrelated input';
      const { sc, top, text, focused } = window.reading;
      if (!sc.isConnected || Math.abs(sc.scrollTop - top) > 1) return 'reading position moved';
      if (!text || text !== d.getSelection().toString()) return 'selection lost';
      if (focused !== d.activeElement) return 'focus changed';
      const notice = d.querySelector('#answer-ready');
      if (notice.hidden) return 'no answer notice';
      notice.querySelector('button').click();
      if (!notice.hidden || sc.scrollTop <= top) return 'View did not navigate';
    `);
    if (issue) throw Error(issue);
  }
  const result = await run("return [editor.closest('form').dataset.count, editor.closest('form').dataset.sent, input.value, d.querySelector('.doc').textContent.includes('next answer from the offline test'), d.querySelector('#follow-up [role=status]').textContent]");
  if (result[0] !== '1' || result[1] !== prompt || result[2] || !result[3]) throw Error('follow-up failed ' + JSON.stringify(result));
}

// Use trusted pointer events. Only the simulated website knows how to
// calculate these results. Every interaction replaces the site's entire card.
async function pictureTest(c, s) {
  const read = (code) => evaluate(c, s, `(() => {
    const d = document.querySelector('iframe[aria-label="Glass Reader"]').contentDocument;
    const pane = d.querySelector('#image-viewer');
    const picture = d.querySelector('#stage .gr-ui :is(img,.pic)') || d.querySelector('#stage :is(img,.pic)');
    const scroll = d.querySelector('#stage .scroller');
    ${code}
  })()`);
  await read(`picture.style.width = '1600px';`);
  await sleep(250);
  const before = await read(`
    picture.scrollIntoView({block:'center',behavior:'instant'});
    const rect = picture.getBoundingClientRect();
    if (!rect.width || rect.width > 621 || rect.height > 294) throw Error('Oversized or empty preview ' + rect.width + 'x' + rect.height);
    const position = scroll.scrollTop;
    picture.click();
    if (!pane.open || !pane.querySelector('section > *')) throw Error('Image viewer did not open');
    const box = pane.querySelector('section');
    if (box.firstElementChild.clientWidth <= rect.width) throw Error('No enlargement');
    pane.querySelector('button').click();
    if (box.scrollWidth <= box.clientWidth) throw Error('No zoom');
    return position;
  `);
  await c.send('Input.dispatchKeyEvent', { type:'rawKeyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27 },s);
  await sleep(180);
  const after = await read(`return { open: pane.open, content: !!pane.querySelector('section > *'), top: scroll.scrollTop, hidden: d.defaultView.frameElement.style.display === 'none' };`);
  if (after.open || after.content || after.hidden || after.top !== before) throw Error('Viewer did not restore reading position ' + JSON.stringify({before,after}));
}

async function experimentTest(c, s) {
  const read = (code) => evaluate(c, s, `(() => {
    const d = document.querySelector('iframe[aria-label="Glass Reader"]').contentDocument;
    const cards = [...d.querySelectorAll('#stage [data-widget]')];
    const card = cards[1];
    ${code}
  })()`);
  const inspect = async (expected) => {
    const result = await read(`return cards.map((n) => [n.dataset.widget, ...[...n.querySelectorAll('output')].map((x) => x.textContent)]);`);
    if (JSON.stringify(result) !== JSON.stringify([['live','450','3'],expected])) throw Error('unexpected widget state ' + JSON.stringify(result));
    if (!await read(`return cards.every((n) => {
      const labels = [...n.querySelectorAll('button[data-kind=checkbox]')].map(b => b.textContent.trim());
      const models = n.textContent.split('Models')[1].split('Benchmark tasks')[0];
      const reps = n.textContent.split('Repetitions per task')[1].split('Custom repetitions')[0];
      return labels.length === 4 && labels.every(x => x && n.textContent.split(x).length === 2)
        && models.replace(/\\s+/g,'') === '1234' && reps.replace(/\\s+/g,'') === '135';
    })`)) throw Error('Missing or repeated live choice label');
  };
  await inspect(['live','450','3']);
  await read(`window.staticPassage = d.querySelector('.doc p');
    window.unchanged = cards[0].firstElementChild;`);
  const click = async (label, index = 0) => {
    const point = await read(`
      const button = [...card.querySelectorAll('button')].filter((n) => (n.getAttribute('aria-label') || n.textContent).trim() === ${JSON.stringify(label)})[${index}];
      if (!button) throw Error('Missing control');
      button.scrollIntoView({block:'center',behavior:'instant'});
      // Let Chrome commit the scroll before dispatching viewport mouse events.
      const frame = () => new Promise(resolve => d.defaultView.requestAnimationFrame(resolve));
      return frame().then(frame).then(() => {
        const b = button.getBoundingClientRect();
        if (!button.contains(d.elementFromPoint(b.x+b.width/2,b.y+b.height/2))) throw Error('Control obscured');
        return { x: b.x + b.width/2, y: b.y + b.height/2 };
      });
    `);
    for (const type of ['mousePressed','mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, ...point, button:'left',clickCount:1 },s);
    await sleep(350);
  };
  await click('Dynamic discovery');
  await inspect(['live','600','4']);
  await click('4');
  await inspect(['live','2400','16']);
  await click('5');
  await inspect(['live','4000','16']);
  await click('1');
  await click('3', 1);
  await click('100');
  await inspect(['live','1200','4']);
  await click('2');
  await inspect(['live','2400','8']);
  await read("card.querySelector('input[type=range]').focus()");
  await c.send('Input.dispatchKeyEvent', { type:'rawKeyDown', key:'ArrowRight', code:'ArrowRight', windowsVirtualKeyCode:39 },s);
  await sleep(350);
  await inspect(['live','3200','8']);
  if (!await read(`return window.staticPassage === d.querySelector('.doc p') && window.unchanged === cards[0].firstElementChild;`)) throw Error('replaced unrelated content');
  await read(`document.querySelector('#experiment-2 button').click()`);
  await sleep(300);
  await inspect(['live','2400','6']);
  await read(`window.detached = document.querySelector('#experiment-2'); window.container = window.detached.parentElement; window.detached.remove();`);
  await sleep(300);
  if (!await read(`return card.dataset.widget === 'snapshot' && !card.querySelector('button:enabled');`)) throw Error('stale controls remained active');
  await read('window.duplicate = window.detached.cloneNode(true); window.container.append(window.detached, window.duplicate)');
  await sleep(400);
  if (!await read("return card.dataset.widget === 'snapshot'")) throw Error('ambiguous source became interactive');
  await read('window.duplicate.remove()');
  await sleep(500);
  await inspect(['live','2400','6']);
}

const STATE = `(() => {
  const f = document.querySelector('iframe[aria-label="Glass Reader"]');
  const D = f?.contentDocument;
  const blocks = D ? [...D.querySelectorAll('.doc > *')] : [];
  return {
    shown: !!f && f.style.display !== 'none',
    title: D?.querySelector('.doc h1')?.textContent.trim(),
    blocks: blocks.length,
    turns: D ? D.querySelectorAll('.doc .turn').length : 0,
    math: D ? D.querySelectorAll('.katex').length : 0,
    imgs: D ? [...D.querySelectorAll('.doc img, .doc .pic')].filter((i) => i.matches('.pic') || (i.complete && i.naturalWidth)).length : 0,
    longest: Math.max(0, ...blocks.map((b) => b.textContent.length)),
    raw: blocks.filter((b) => !b.matches('pre, .code, [class*="code"]') && /<\\/?[A-Za-z][\\w-]*[^>]*>/.test(b.textContent)).length,
    junk: blocks.filter((b) => !b.matches('pre, .code, [class*="code"]') && /\\{[@#/:][a-z]|[\\ue200-\\ue2ff]|【|^\\s*#{1,6}\\s/.test(b.textContent)).map((b) => b.textContent.trim().slice(0, 60)),
    text: D?.querySelector('.doc')?.textContent || '',
    ui: D ? D.querySelectorAll('.doc .gr-ui').length : 0,
    theme: D?.body.dataset.theme,
    fonts: D ? [...D.fonts].filter((x) => x.status === 'loaded').length : 0,
    toast: D?.querySelector('#toast')?.textContent,
    error: D?.querySelector('#error, .error')?.textContent?.trim().slice(0, 200) || undefined,
    tail: blocks.slice(-1)[0]?.textContent.trim().slice(0, 90),
  };
})()`;

async function main() {
  if (!CHROME) { console.error('No Chrome or Chromium found (set CHROME=/path/to/chrome).'); process.exit(1); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gr-ext-test-'));
  fs.mkdirSync(OUT, { recursive: true });
  // The extension as built, plus <all_urls> (see the top).
  const ext = path.join(tmp, 'ext');
  fs.cpSync(path.join(ROOT, 'dist', 'glass-reader-extension'), ext, { recursive: true });
  const man = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  man.host_permissions = ['<all_urls>'];
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(man));

  const proxy = await sites(certificate(tmp));
  const c = chrome(path.join(tmp, 'profile'), proxy.address().port);
  const logs = [];
  c.on((m) => {
    if (m.method === 'Runtime.consoleAPICalled' && /^(error|warning)$/.test(m.params.type)) logs.push(m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 300));
    if (m.method === 'Runtime.exceptionThrown') logs.push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 300));
  });
  let failed = 0;
  try {
    const { id } = await c.send('Extensions.loadUnpacked', { path: ext });
    await sleep(800);
    const sw = (await c.send('Target.getTargets')).targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(id));
    if (!sw) throw new Error('the extension\'s service worker didn\'t start');
    const { sessionId: bg } = await c.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    await c.send('Runtime.enable', {}, bg);

    for (const [name, url] of Object.entries(PAGES)) {
      if (want.length && !want.some((w) => name.includes(w))) continue;
      logs.length = 0;
      const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId: s } = await c.send('Target.attachToTarget', { targetId, flatten: true });
      await c.send('Runtime.enable', {}, s);
      await c.send('Page.enable', {}, s);
      await c.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, s);
      await c.send('Page.navigate', { url }, s);
      await sleep(2500);
      let state = {};
      try {
        // The button's handler, on this tab.
        const click = `chrome.tabs.query({}).then((ts) => openIn(ts.find((t) => t.url === ${JSON.stringify(url)})))`;
        await evaluate(c, bg, click);
        await sleep(5000);
        state = await evaluate(c, s, STATE);
        const shot = await c.send('Page.captureScreenshot', { format: 'png' }, s);
        fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(shot.data, 'base64'));
        if (['explorer','chatgpt-now','claude-now'].includes(name)) await pictureTest(c, s);
        if (name === 'chatgpt-now') {
          const valid = await evaluate(c, s, `(() => {
            const doc = document.querySelector('iframe[aria-label="Glass Reader"]').contentDocument.querySelector('.doc');
            const p = [...doc.querySelectorAll('p')].find(x => x.textContent.includes('Windows goes first'));
            return p?.querySelector('a[href="https://paper.example/study"]')?.textContent === 'Research paper'
              && p.querySelector('a[href="https://archive.example/info"]')?.textContent === 'archive.example'
              && doc.querySelectorAll('img[src*="circle"]').length === 1
              && !!doc.querySelector('.gr-ui img[src*="circle"]')
              && !!doc.querySelector('a[href="https://paper.example/code"]');
          })()`);
          if (!valid) throw Error('Citation logo escaped into the reader or inline links were lost');
        }
        if (name === 'live-experiment') await experimentTest(c, s);
        if (['chatgpt-now', 'claude-now', 'gemini', 'chatgpt-share'].includes(name)) await followUpTest(c, s, name);
        // The button again puts it away.
        await evaluate(c, bg, click);
        await sleep(800);
        state.closed = await evaluate(c, s, `document.querySelector('iframe[aria-label="Glass Reader"]').style.display === 'none'`);
        if (name === 'live-experiment') {
          await evaluate(c, s, "document.querySelector('#experiment-2 button').click()");
          await evaluate(c, bg, click);
          await sleep(1500);
          const restored = await evaluate(c, s, `(() => {
            const d = document.querySelector('iframe[aria-label="Glass Reader"]').contentDocument;
            return d.querySelector('.doc p') === window.staticPassage &&
              d.querySelectorAll('[data-widget="live"]')[1]?.querySelector('output')?.textContent === '3200';
          })()`);
          if (!restored) throw Error('Reopen did not preserve static content and reconnect the live card');
        }
      } catch (e) { logs.push('harness: ' + String(e.message || e).slice(0, 300)); }
      logs.push(...F.live.problems(name, state.text || '', state));
      delete state.text;
      const ok = state.shown && state.blocks > 5 && state.turns === EXPECT[name] && state.imgs >= (F.expectImages[name] || 0) && state.longest < 1500 && !state.raw && !state.junk.length && state.closed && !state.error && !logs.length;
      if (!ok) failed++;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`, JSON.stringify(state));
      for (const l of logs) console.log('     ', l);
      await c.send('Target.closeTarget', { targetId });
    }
    // Chats from a desktop app, as the reader asks for them ({ type: 'capture', claude }):
    // found in this browser's account, read in a background tab that closes again.
    for (const [name, a] of Object.entries(F.appChats || {})) {
      if (want.length && !want.some((w) => name.includes(w))) continue;
      logs.length = 0;
      let page = {}, tabs = -1;
      try {
        const fn = a.claude ? 'captureClaudeChat' : 'captureChatGPT';
        page = await evaluate(c, bg, `${fn}(${JSON.stringify(a.claude || a.chatgpt)}).catch((e) => ({ error: String(e.message || e) }))`);
        await sleep(500);
        tabs = await evaluate(c, bg, `chrome.tabs.query({}).then((ts) => ts.filter((t) => /claude\\.ai|chatgpt\\.com/.test(t.url || '')).length)`);
      } catch (e) { logs.push('harness: ' + String(e.message || e).slice(0, 300)); }
      const turns = (String(page.content || '').match(/id="gr-turn-/g) || []).length;
      const ok = !tabs && (a.error ? a.error.test(page.error || '') : !page.error && page.title === a.title && turns === a.turns && String(page.url).includes(a.url)) && !logs.length;
      if (!ok) failed++;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`, JSON.stringify({ error: page.error, title: page.title, url: page.url, turns, tabs }));
      for (const l of logs) console.log('     ', l);
    }
  } catch (e) {
    failed++;
    console.log('FAIL', e.message || e);
  } finally {
    c.kill();
    proxy.close();
    await sleep(300);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Chrome still holds a file (Windows): the system clears its temporary folder */ }
  }
  console.log(failed ? `${failed} failed` : 'all passed', '· screenshots in', path.relative(process.cwd(), OUT));
  process.exit(failed ? 1 : 0);
}

main();
