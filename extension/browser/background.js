// How Glass Reader reads a page in a browser tab. Part of the browser extension
// (scripts/build-extension.js puts it after extension/standalone/background.js); the
// iPad userscript and the Android app take extract() from here.

// Reads one tab.
async function captureTab(tab, debug = {}) {
  if (!tab?.id || !/^https?:/.test(tab.url || '')) return { error: 'This tab has no page to read.' };
  debug.host = new URL(tab.url).hostname;
  // A tab still loading, or showing a dialog, can stall script injection: don't wait forever.
  const res = await within(15000, (async () => {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['Readability.js'] });
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extract });
    return r;
  })());
  if (!res) return { error: 'The page didn’t respond (still loading?). Try again in a moment.', url: tab.url };
  let page = res.result || { error: 'Nothing to read on this tab.', url: tab.url };

  // Little text on the page itself: the content probably lives in an iframe (Claude
  // artifacts, embedded posts, some newsletter hosts). Read every frame, keep the fullest.
  if (page.weak) {
    const best = await fromFrames(tab.id, debug);
    if (best && best.text > (page.text || 0)) page = { ...best, title: page.title || best.title, url: page.url };
    delete page.weak;
  }

  // Google Docs draws text on a canvas; ask Docs for the document itself instead.
  if (page.kind === 'gdoc') {
    // Markdown export first (best formatting), then Docs' plain mobile view (served
    // from docs.google.com itself, fast, follows document tabs), then the HTML export.
    for (const src of page.sources) {
      const got = await within(src.wait, fetchText(tab.id, src.url));
      debug[src.type] = got?.body ? got.body.length : (got?.status || 'timeout');
      if (!got?.body) continue;
      if (src.type === 'md') return { kind: 'markdown', title: page.title, url: page.url, content: got.body };
      const m = got.body.match(/<body[^>]*>([\s\S]*)<\/body>/i);
      const html = (m ? m[1] : got.body).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
      return { kind: 'html', title: page.title, url: page.url, content: html };
    }
    return { error: 'Google Docs didn’t send the document (are you signed in, and allowed to download it?).' };
  }

  if (page.kind === 'diff' && page.diffUrl) {
    // GitHub serves .diff files from another host for private repos; fetching from here
    // (with the extension's host access, and your GitHub sign-in) avoids the page's CORS.
    try {
      const r = await fetch(page.diffUrl, { credentials: 'include' });
      if (r.ok) page.diff = await r.text();
    } catch { /* fall back to the page's own fetch below */ }
    if (!page.diff) {
      const [r2] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [page.diffUrl],
        func: async (u) => { try { const r = await fetch(u); return r.ok ? r.text() : null; } catch { return null; } },
      });
      page.diff = r2?.result || null;
    }
    if (!page.diff) return page.fallback || { error: 'GitHub didn’t send the diff.' };
    delete page.fallback;
  }
  return page;
}

// Fetch as the page would (same origin, your sign-in), then from here (no CORS).
// { body } on success, else { status } saying what went wrong (for the capture log).
async function fetchText(tabId, url) {
  let status = 'failed';
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId }, args: [url],
      func: async (u) => {
        try { const r = await fetch(u, { credentials: 'include' }); return r.ok ? { body: await r.text() } : { status: r.status }; }
        catch (e) { return { status: 'page:' + (e?.name || 'error') }; }
      },
    });
    if (r?.result?.body) return r.result;
    status = r?.result?.status || status;
  } catch { /* fall through */ }
  try {
    const r = await fetch(url, { credentials: 'include' });
    if (r.ok) return { body: await r.text() };
    status += '/' + r.status;
  } catch (e) { status += '/' + (e?.name || 'error'); }
  return { status };
}

const within = (ms, p) => Promise.race([p.catch(() => null), new Promise((r) => setTimeout(() => r(null), ms))]);

// Run extract() in every frame of the tab; the result with the most text. Ads and
// trackers often have frames that never answer, so each gets 3 seconds.
async function fromFrames(tabId, debug = {}) {
  if (!chrome.webNavigation) return fromAllFrames(tabId, debug);
  let frames = [];
  try { frames = await chrome.webNavigation.getAllFrames({ tabId }); } catch { return null; }
  frames = (frames || []).filter((f) => f.frameId !== 0 && /^https?:|^about:|^blob:/.test(f.url));
  debug.frames = frames.length;
  const results = await Promise.all(frames.map((f) => within(3000, (async () => {
    const target = { tabId, frameIds: [f.frameId] };
    await chrome.scripting.executeScript({ target, files: ['Readability.js'] });
    const [r] = await chrome.scripting.executeScript({ target, func: extract });
    return r?.result;
  })())));
  debug.framesAnswered = results.filter(Boolean).length;
  return results.filter((p) => p && p.kind === 'html' && p.text > 0).sort((a, b) => b.text - a.text)[0] || null;
}

// Not connected to the desktop app (so no webNavigation permission): every frame it may
// read, in one go, given 4 seconds.
async function fromAllFrames(tabId, debug = {}) {
  const target = { tabId, allFrames: true };
  const rs = await within(4000, (async () => {
    await chrome.scripting.executeScript({ target, files: ['Readability.js'] });
    return chrome.scripting.executeScript({ target, func: extract });
  })());
  const results = (rs || []).filter((r) => r.frameId !== 0).map((r) => r.result);
  debug.framesAnswered = results.filter(Boolean).length;
  return results.filter((p) => p && p.kind === 'html' && p.text > 0).sort((a, b) => b.text - a.text)[0] || null;
}

// Runs inside the page (so it sees what you see, signed in). Must be self-contained.
async function extract() {
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return u; } };
  const title = () => document.title.replace(/\s+[-–|·]\s+[^-–|·]{1,40}$/, '').trim() || document.title;

  // Formulas: whatever drew them (KaTeX, MathJax, Wikipedia, MathML), keep the TeX on a
  // plain <span data-math> so it survives the clean-up below and Readability (which drops
  // classes and scripts). The reader draws them again. MathML without TeX stays as it is.
  const mathify = (root) => {
    const doc = root.ownerDocument || root;
    const texOf = (el) => (el?.querySelector('annotation[encoding="application/x-tex"], annotation[encoding="TeX"], annotation[encoding="text/x-tex"]')?.textContent || '').trim();
    const put = (el, tex, display) => {
      tex = (tex || '').trim().replace(/^\{\\displaystyle\s*([\s\S]*)\}$/, '$1');
      if (!tex) return;
      const s = doc.createElement('span');
      s.setAttribute('data-math', tex);
      s.setAttribute('data-display', display ? '1' : '0');
      s.textContent = tex;
      el.replaceWith(s);
    };
    const each = (sel, fn) => [...root.querySelectorAll(sel)].forEach((el) => { if (root.contains(el) && !el.parentElement?.closest('[data-display]')) fn(el); });
    each('[data-math]:not([data-display])', (el) => put(el, el.getAttribute('data-math'),
      /\bmath-(block|display)\b/.test(el.className || '') || !!el.querySelector('.katex-display, math[display="block"]')));
    each('script[type^="math/tex"]', (el) => {
      for (let p = el.previousElementSibling; p && /^(MathJax|mjx)/.test(p.className || p.id || ''); p = el.previousElementSibling) p.remove();
      put(el, el.textContent, /mode\s*=\s*display/.test(el.type));
    });
    each('.katex-display, .katex', (el) => put(el, texOf(el), el.matches('.katex-display') || !!el.parentElement?.closest('.katex-display')));
    each('mjx-container', (el) => put(el, el.getAttribute('data-latex') || texOf(el), /^(true|block)$/.test(el.getAttribute('display') || '')));
    each('.mwe-math-element', (el) => { const m = el.querySelector('math'); put(el, texOf(m) || m?.getAttribute('alttext'), /--display/.test(el.className) || m?.getAttribute('display') === 'block'); });
    each('math', (el) => put(el, texOf(el) || el.getAttribute('alttext'), el.getAttribute('display') === 'block'));
    return root;
  };

  // Make an HTML fragment safe to read elsewhere: absolute links and images, real
  // image sources for lazy-loaded pictures, and no page furniture.
  const clean = (root) => {
    mathify(root);
    root.querySelectorAll('script, style, noscript, iframe, button, form, input, select, textarea, ' +
      'svg.octicon, a.anchor, clipboard-copy, .zeroclipboard-container, [aria-hidden="true"]:not(img)').forEach((n) => n.remove());
    root.querySelectorAll('img').forEach((img) => {
      let src = img.getAttribute('src') || '';
      if (!src || src.startsWith('data:')) {
        src = img.getAttribute('data-src') || img.getAttribute('data-original') ||
          (img.getAttribute('srcset') || img.getAttribute('data-srcset') || '').split(',').pop().trim().split(/\s+/)[0] || src;
      }
      if (!src) { img.remove(); return; }
      img.setAttribute('src', abs(src));
      img.removeAttribute('srcset');
      img.removeAttribute('loading');
    });
    root.querySelectorAll('picture source').forEach((s) => s.remove());
    // Code blocks with a toolbar inside (language label, "Copy code"): keep just the code.
    root.querySelectorAll('pre').forEach((pre) => {
      const code = pre.querySelector('code');
      if (!code || pre.children.length === 1 && pre.firstElementChild === code) return;
      const lang = (code.className.match(/language-[\w+-]+/) || [''])[0];
      const fresh = document.createElement('pre'), c = document.createElement('code');
      if (lang) c.className = lang;
      c.textContent = code.textContent;
      fresh.appendChild(c);
      pre.replaceWith(fresh);
    });
    root.querySelectorAll('a[href]').forEach((a) => a.setAttribute('href', abs(a.getAttribute('href'))));
    return root;
  };

  // 1. Selected text: read just that.
  const sel = getSelection();
  if (sel && !sel.isCollapsed && sel.toString().trim().length > 40) {
    const div = document.createElement('div');
    for (let i = 0; i < sel.rangeCount; i++) div.appendChild(sel.getRangeAt(i).cloneContents());
    return { kind: 'html', title: title(), url: location.href, content: clean(div).innerHTML, selection: true };
  }

  // 1a. ChatGPT and Claude: the whole conversation from the site's own API (what the
  // page itself loads, with your sign-in; the page only keeps some messages on screen,
  // and its markup changes often). Markdown, each prompt a heading like Claude Code
  // sessions. Canvases / artifacts (their latest version) and images come along.
  // Nothing leaves this page.
  const demote = (md) => { let fence = false; return md.split('\n').map((l) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    return !fence && /^#{1,5}\s/.test(l) ? '#' + (l.startsWith('##') ? '' : '#') + l : l;
  }).join('\n'); };
  const shift = (md, n) => { let fence = false; return md.split('\n').map((l) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    const m = !fence && l.match(/^(#{1,6})(\s.*)$/);
    return m ? '#'.repeat(Math.min(6, m[1].length + n)) + m[2] : l;
  }).join('\n'); };
  const fenced = (code, lang = '') => {
    const f = '`'.repeat(Math.max(3, ...(code.match(/`{3,}/g) || []).map((x) => x.length + 1)));
    return `${f}${lang}\n${code}\n${f}`;
  };
  // A canvas / artifact as Markdown under its own heading. kind: markdown | code | html | svg | mermaid
  const artifactMd = (label, a) => {
    const content = String(a.content || '').replace(/\s+$/, '');
    let body;
    if (a.kind === 'markdown') body = shift(content, 3);
    else if (a.kind === 'mermaid') body = fenced(content, 'mermaid');
    else if (a.kind === 'svg' && /^\s*(<\?xml[^>]*>\s*)?<svg\b/i.test(content)) body = content.replace(/<\?xml[^>]*>/, '').replace(/\n\s*\n/g, '\n');
    else if (a.kind === 'html') {
      const d = new DOMParser().parseFromString(content, 'text/html');
      d.querySelectorAll('script, style, noscript, link, meta, template').forEach((n) => n.remove());
      mathify(d.body);
      d.body.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => { const x = d.createElement('h' + Math.min(6, +h.localName[1] + 3)); x.append(...h.childNodes); h.replaceWith(x); });
      body = d.body.textContent.replace(/\s+/g, ' ').trim().length > 120
        ? `<div>\n${d.body.innerHTML.replace(/\n\s*\n/g, '\n').trim()}\n</div>` : fenced(content, 'html');
    } else body = fenced(content, a.lang || '');
    return `### ${label}: ${(a.title || 'Untitled').replace(/\n/g, ' ')}\n\n${body}`;
  };
  // A prompt → its heading (the first line, as plain text) and the rest, to quote. Pasted
  // notes keep their shape: "•" bullets (alone on a line, or before the text) become a list.
  const promptParts = (prompt) => {
    const L = prompt.replace(/\r/g, '').split('\n'), tidy = [];
    // A bullet alone on its line ("•", or Markdown's "-" / "*" with the text on the next
    // line, which Markdown reads as an empty item) takes the text that follows.
    let fence = false;
    for (let i = 0; i < L.length; i++) {
      if (/^\s*(`{3,}|~{3,})/.test(L[i])) fence = !fence;
      const b = !fence && L[i].match(/^(\s*)[-*+•◦▪●‣∙]\s*$/);
      if (b) {
        let j = i + 1;
        while (j < L.length && !L[j].trim()) j++;
        if (j < L.length && !/^\s*([-*+•◦▪●‣∙]\s*$|(`{3,}|~{3,})|#{1,6}\s)/.test(L[j])) { tidy.push(`${b[1]}- ${L[j].trim()}`); i = j; continue; }
      }
      tidy.push(L[i].replace(/^(\s*)[•◦▪●‣∙]\s+/, '$1- '));
    }
    const at = tidy.findIndex((l) => l.trim());
    const first = at < 0 ? '' : tidy[at].trim();
    const plain = first.replace(/^(#{1,6}\s+|>\s*|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, '').replace(/\*\*|__|`/g, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
    const cut = plain.length > 120;
    const head = cut ? plain.slice(0, 119) + '…' : plain;
    const rest = (cut ? tidy.slice(at) : tidy.slice(at + 1)).join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '');
    return { head, rest };
  };
  const chatDoc = (name, heading, turns) => {
    const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const answered = turns.filter((t) => t.answers.length || t.extras?.length).length;
    const parts = [`# ${heading}`, `*${name} · ${answered} answer${answered === 1 ? '' : 's'}*`];
    turns.forEach((t, i) => {
      const { head: h, rest } = promptParts(t.prompt);
      const head = h || (t.images?.length ? 'Image' : `${name}’s answer`);
      if (i) parts.push('---');
      parts.push(`<h2 id="gr-turn-${i + 1}">${esc(head)}</h2>`);
      // Quoted as written, but a pasted document's "# Title" is a bold line there, not a
      // heading (it would outrank the prompts themselves).
      let fence = false;
      if (rest.trim()) parts.push(rest.split('\n').map((l) => {
        if (/^\s*(`{3,}|~{3,})/.test(l)) fence = !fence;
        return '> ' + (fence ? l : l.replace(/^\s*#{1,6}\s+(.*?)\s*#*\s*$/, (_, t) => (t ? `**${t}**` : '')));
      }).join('\n'));
      for (const src of t.images || []) parts.push(`![Your image](${src})`);
      if (t.answers.length) parts.push(t.answers.map(demote).join('\n\n---\n\n'));
      for (const x of t.extras || []) parts.push(x);
    });
    return parts.join('\n\n') + '\n';
  };
  // Artifacts edited over several turns are shown once, in their latest version, after the
  // last answer that changed them; where they began, a line points ahead to it.
  const placeArtifacts = (turns, list, label) => {
    for (const a of list) {
      if (!a.content || a.at < 0 || !turns[a.at]) continue;
      (turns[a.at].extras ??= []).push(artifactMd(label, a));
      if (a.from >= 0 && a.from < a.at) (turns[a.from].extras ??= []).push(`*${label} “${a.title || 'Untitled'}”: its latest version is further down.*`);
    }
  };
  const blobData = (b) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(null); r.readAsDataURL(b); });

  // ChatGPT's newer answers mix Markdown with its own UI: components (<box>, <row>,
  // <badge>, <divider/>, <AsyncImageGroup/>, <WritingBlock>…, with JSX in attributes)
  // and small interactive widgets written as templates ({@body const questions = […]},
  // {#each questions as q, i}, {#if submitted}…{/if}). A browser reads <divider/> as an
  // element left open that swallows the rest of the answer, and the templates are code.
  // So: the templates are run here (data and loops; nothing that depends on what you'd
  // click), a quiz becomes its questions with the answers, containers become paragraphs,
  // pictures the pictures (or a caption), and any other tag that isn't plain formatting
  // goes, keeping its text. Code and formulas are left alone.

  // A small, safe JavaScript expression reader for those templates (no eval: the chat
  // sites forbid it, and nothing here should be able to do anything but compute).
  const NOPE = Symbol('unknown'), STATE = Symbol('state'), INIT = Symbol('initial');
  const OWN = new WeakSet(), own = (f) => (OWN.add(f), f);
  const METHODS = new Set(['map', 'filter', 'reduce', 'some', 'every', 'find', 'findIndex', 'includes', 'indexOf', 'join', 'slice',
    'concat', 'flat', 'flatMap', 'at', 'keys', 'values', 'entries', 'toFixed', 'toUpperCase', 'toLowerCase', 'trim', 'split',
    'startsWith', 'endsWith', 'padStart', 'padEnd', 'repeat', 'charAt', 'toString', 'toLocaleString', 'replace', 'replaceAll']);
  const GLOBALS = Object.assign(Object.create(null), {
    Number: own((x) => Number(x)), String: own((x) => String(x)), Boolean: own((x) => Boolean(x)),
    parseInt: own((x, b) => parseInt(x, b)), parseFloat: own((x) => parseFloat(x)),
    Math: Object.fromEntries(['max', 'min', 'round', 'floor', 'ceil', 'abs', 'sqrt', 'pow', 'sign', 'trunc'].map((k) => [k, own((...a) => Math[k](...a))])),
    Object: { keys: own((o) => Object.keys(o)), values: own((o) => Object.values(o)), entries: own((o) => Object.entries(o)) },
    Array: { isArray: own((a) => Array.isArray(a)), from: own((a) => Array.from(a)) },
    JSON: { stringify: own((v) => JSON.stringify(v)) },
  });
  const skipStr = (s, i) => { const q = s[i]; for (i++; i < s.length && s[i] !== q; i++) { if (s[i] === '\\') i++; else if (s[i] === '\n' && q !== '`') return i; } return i + 1; };
  // s[i] is ( [ or {: the index after its partner, or -1.
  const skipBalanced = (s, i) => {
    const pair = { '(': ')', '[': ']', '{': '}' }, want = [pair[s[i]]];
    for (i++; i < s.length && want.length; i++) {
      const c = s[i];
      if (c === '"' || c === "'" || c === '`') { i = skipStr(s, i) - 1; continue; }
      if (pair[c]) want.push(pair[c]); else if (c === want[want.length - 1]) want.pop();
    }
    return want.length ? -1 : i;
  };
  const jsLex = (src) => {
    const out = [];
    for (let i = 0; i < src.length;) {
      const c = src[i], rest = src.slice(i);
      let m;
      if (/\s/.test(c)) { i++; continue; }
      if ((m = /^(?:0[xX][\da-fA-F]+|\d*\.?\d+(?:[eE][+-]?\d+)?)/.exec(rest)) && /[\d.]/.test(c)) { out.push({ t: 'num', v: Number(m[0]) }); i += m[0].length; continue; }
      if ((m = /^[A-Za-z_$][\w$]*/.exec(rest))) { out.push({ t: 'id', v: m[0] }); i += m[0].length; continue; }
      if (c === '"' || c === "'") {
        const end = skipStr(src, i);
        if (src[end - 1] !== c) throw new SyntaxError('string');
        out.push({ t: 'str', v: unesc(src.slice(i + 1, end - 1)) }); i = end; continue;
      }
      if (c === '`') {
        const end = skipStr(src, i), body = src.slice(i + 1, end - 1), parts = [];
        let k = 0, from = 0;
        while ((k = body.indexOf('${', k)) >= 0) {
          const e = skipBalanced(body, k + 1);
          if (e < 0) throw new SyntaxError('template');
          parts.push(unesc(body.slice(from, k)), body.slice(k + 2, e - 1));
          k = from = e;
        }
        parts.push(unesc(body.slice(from)));
        out.push({ t: 'tpl', v: parts }); i = end; continue;
      }
      m = /^(?:\.\.\.|===|!==|\*\*|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.(?!\d))/.exec(rest);
      const p = m ? m[0] : c;
      out.push({ t: 'p', v: p }); i += p.length;
    }
    return out;
  };
  function unesc(s) {
    return s.replace(/\\(u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|[\s\S])/g, (_, e) => (/^u\{/.test(e) ? String.fromCodePoint(parseInt(e.slice(2, -1), 16))
      : /^[ux]/.test(e) && e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : { n: '\n', t: '\t', r: '', b: '', f: '', v: '', 0: '\0' }[e] ?? e));
  }
  const PREC = { '??': 1, '||': 2, '&&': 3, '==': 6, '!=': 6, '===': 6, '!==': 6, '<': 7, '>': 7, '<=': 7, '>=': 7, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10, '**': 11 };
  const BAD = /^(constructor|prototype|__\w*)$/;
  const getProp = (o, k) => {
    if (o == null) throw new TypeError('no object');
    if (BAD.test(String(k))) throw new TypeError('blocked');
    const v = o[k];
    if (typeof v === 'function' && !OWN.has(v) && !(METHODS.has(k) && (Array.isArray(o) || typeof o === 'string' || typeof o === 'number'))) throw new TypeError('blocked');
    return v;
  };
  // Source → a function of the scope (a prototype chain of plain objects).
  const jsParse = (src) => {
    const tk = jsLex(src);
    let p = 0;
    const is = (v, t = 'p') => tk[p] && tk[p].t === t && tk[p].v === v;
    const eat = (v) => { if (!is(v)) throw new SyntaxError('expected ' + v); p++; };
    const list = (close, item) => { const xs = []; while (!is(close)) { xs.push(item()); if (!is(close)) eat(','); } p++; return xs; };
    const spreadable = () => (is('...') ? (p++, { spread: expr() }) : { v: expr() });
    const arrow = (params) => {
      if (is('{')) throw new SyntaxError('block body');
      const body = expr();
      return (s) => own((...a) => { const sc = Object.create(s); params.forEach((n, i) => { sc[n] = a[i]; }); return body(sc); });
    };
    function expr() {
      if (tk[p]?.t === 'id' && tk[p + 1]?.t === 'p' && tk[p + 1].v === '=>') { const n = tk[p].v; p += 2; return arrow([n]); }
      if (is('(')) {
        let d = 0, k = p;
        for (; k < tk.length; k++) { if (tk[k].t === 'p' && tk[k].v === '(') d++; else if (tk[k].t === 'p' && tk[k].v === ')' && !--d) break; }
        if (tk[k + 1]?.t === 'p' && tk[k + 1].v === '=>') {
          const params = tk.slice(p + 1, k).filter((t) => !(t.t === 'p' && t.v === ','));
          if (params.some((t) => t.t !== 'id')) throw new SyntaxError('params');
          p = k + 2;
          return arrow(params.map((t) => t.v));
        }
      }
      const c = binary(1);
      if (!is('?')) return c;
      p++;
      const a = expr(); eat(':'); const b = expr();
      return (s) => (c(s) ? a(s) : b(s));
    }
    function binary(min) {
      let l = unary();
      for (;;) {
        const t = tk[p], op = t?.t === 'p' ? t.v : null, pr = PREC[op];
        if (!pr || pr < min) return l;
        p++;
        const r = binary(op === '**' ? pr : pr + 1), L = l;
        l = (s) => {
          if (op === '&&') return L(s) && r(s);
          if (op === '||') return L(s) || r(s);
          if (op === '??') return L(s) ?? r(s);
          const a = L(s), b = r(s);
          switch (op) {
            case '==': return a == b; case '!=': return a != b; case '===': return a === b; case '!==': return a !== b; // eslint-disable-line eqeqeq
            case '<': return a < b; case '>': return a > b; case '<=': return a <= b; case '>=': return a >= b;
            case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b; case '%': return a % b;
            default: return a ** b;
          }
        };
      }
    }
    function unary() {
      if (is('!') || is('-') || is('+') || is('typeof', 'id')) {
        const op = tk[p++].v, x = unary();
        return op === '!' ? (s) => !x(s) : op === '-' ? (s) => -x(s) : op === '+' ? (s) => +x(s) : (s) => typeof x(s);
      }
      return postfix(primary());
    }
    function postfix(f) {
      for (;;) {
        const opt = is('?.');
        if (is('.') || opt) {
          p++;
          if (opt && (is('(') || is('['))) continue; // a?.(…) / a?.[…]: handled below as plain
          const o = f, k = tk[p++];
          if (k?.t !== 'id') throw new SyntaxError('property');
          f = Object.assign((s) => { const x = o(s); return opt && x == null ? undefined : getProp(x, k.v); }, { obj: o, key: () => k.v, opt });
        } else if (is('[')) {
          p++;
          const o = f, k = expr(); eat(']');
          f = Object.assign((s) => getProp(o(s), k(s)), { obj: o, key: k });
        } else if (is('(')) {
          p++;
          const callee = f, args = list(')', spreadable);
          f = (s) => {
            const a = args.flatMap((x) => (x.spread ? [...x.spread(s)] : [x.v(s)]));
            if (callee.obj) {
              const o = callee.obj(s);
              if (callee.opt && o == null) return undefined;
              const fn = getProp(o, callee.key(s));
              if (typeof fn !== 'function') throw new TypeError('not a function');
              return fn.apply(o, a);
            }
            const fn = callee(s);
            if (!OWN.has(fn)) throw new TypeError('not callable');
            return fn(...a);
          };
        } else return f;
      }
    }
    function primary() {
      const t = tk[p++];
      if (!t) throw new SyntaxError('end');
      if (t.t === 'num' || t.t === 'str') return () => t.v;
      if (t.t === 'tpl') {
        const fs = t.v.map((x, i) => (i % 2 ? jsParse(x) : () => x));
        return (s) => fs.map((f) => { const v = f(s); return v == null ? '' : String(v); }).join('');
      }
      if (t.t === 'id') {
        const lit = { true: true, false: false, null: null, undefined, NaN, Infinity };
        if (t.v in lit) return () => lit[t.v];
        return (s) => {
          if (!(t.v in s)) throw NOPE;
          const v = s[t.v];
          if (v === STATE) throw NOPE;
          return v;
        };
      }
      if (t.v === '(') { const e = expr(); eat(')'); return e; }
      if (t.v === '[') {
        const xs = list(']', spreadable);
        return (s) => xs.flatMap((x) => (x.spread ? [...x.spread(s)] : [x.v(s)]));
      }
      if (t.v === '{') {
        const props = list('}', () => {
          if (is('...')) { p++; return { spread: expr() }; }
          const k = tk[p++];
          let key;
          if (k.t === 'p' && k.v === '[') { key = expr(); eat(']'); } else if (k.t === 'id' || k.t === 'str' || k.t === 'num') key = () => k.v;
          else throw new SyntaxError('key');
          if (is(':')) { p++; return { key, v: expr() }; }
          if (k.t !== 'id') throw new SyntaxError('shorthand');
          return { key, v: jsParse(k.v) };
        });
        return (s) => {
          const o = {};
          for (const x of props) {
            if (x.spread) Object.assign(o, x.spread(s));
            else { const k = String(x.key(s)); if (!BAD.test(k)) o[k] = x.v(s); }
          }
          return o;
        };
      }
      throw new SyntaxError('unexpected ' + t.v);
    }
    const e = expr();
    if (p < tk.length) throw new SyntaxError('trailing');
    return e;
  };
  const jsEval = (src, scope) => jsParse(src)(scope);

  // The scope with state at what it starts as (useState(4) → 4), and what is computed
  // from it. Only for drawings: a picture of the widget as it first appears. Everywhere
  // else state stays unknown, so nothing that depends on a click is taken as given.
  const initialView = (scope) => {
    const init = scope[INIT];
    if (!init) return scope;
    const o = Object.create(scope);
    for (const k of Object.keys(init)) if (scope[k] === STATE) o[k] = init[k];
    return o;
  };

  // {@body const x = …} / {@const …}: data, and React-style state (unknown until clicked).
  const runBody = (src, scope) => {
    const stmts = [];
    for (let i = 0, from = 0; i <= src.length; i++) {
      const c = src[i];
      if (c === '"' || c === "'" || c === '`') { i = skipStr(src, i) - 1; continue; }
      if (c === '(' || c === '[' || c === '{') { const e = skipBalanced(src, i); if (e < 0) break; i = e - 1; continue; }
      if (c === ';' || c === '\n' && /^\s*(const|let|var|function)\b/.test(src.slice(i + 1)) || i === src.length) { stmts.push(src.slice(from, i)); from = i + 1; }
    }
    for (const st of stmts) {
      const m = /^\s*(?:const|let|var)\s+(\[[^\]]*\]|\{[^}]*\}|[\w$]+)\s*=(?!=)\s*([\s\S]+?)\s*$/.exec(st);
      if (!m) continue;
      const names = m[1].replace(/[[\]{}]/g, '').split(',').map((x) => x.split(':').pop().split('=')[0].trim()).filter(Boolean);
      const hook = /^(?:[\w$]+\.)?use([A-Z]\w*)\s*\(/.exec(m[2]);
      const init = scope[INIT];
      if (hook) {
        names.forEach((n, i) => { scope[n] = i === 1 && /^(State|Reducer)$/.test(hook[1]) ? own(() => undefined) : STATE; });
        // What it starts as (useState(4)): only drawings use it (see initialView).
        if (init && hook[1] === 'State' && m[1][0] === '[') {
          const open = hook.index + hook[0].length - 1, end = skipBalanced(m[2], open);
          try { if (end > 0) init[names[0]] = jsEval(m[2].slice(open + 1, end - 1), initialView(scope)); } catch { /* no plain start value */ }
        }
        continue;
      }
      try {
        const v = jsEval(m[2], scope);
        if (m[1][0] === '[') names.forEach((n, i) => { scope[n] = v?.[i]; });
        else if (m[1][0] === '{') names.forEach((n) => { scope[n] = v?.[n]; });
        else scope[names[0]] = v;
      } catch {
        names.forEach((n) => { scope[n] = STATE; });
        if (init && /^[\w$]+$/.test(m[1])) { try { init[names[0]] = jsEval(m[2], initialView(scope)); } catch { /* depends on more than state */ } }
      }
    }
  };

  // A quiz's questions, whatever the fields are called: each question with its options to
  // tap (the reader shows right or wrong, and the explanation, once one is picked: no
  // script, just CSS on the chosen radio button). Without an answer key it's a poll:
  // options to pick, nothing to reveal.
  let uiSeq = 0;
  const uiId = () => `gr${Date.now().toString(36).slice(-4)}${(uiSeq++).toString(36)}`;
  const escH = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const quizMd = (xs) => {
    if (!Array.isArray(xs) || !xs.length || !xs.every((x) => x && typeof x === 'object')) return null;
    const pick = (x, keys, ok) => keys.find((k) => k in x && ok(x[k]));
    const str = (v) => typeof v === 'string' || typeof v === 'number';
    const qk = pick(xs[0], ['question', 'q', 'prompt', 'stem', 'text', 'title'], (v) => typeof v === 'string');
    const ok = pick(xs[0], ['options', 'opts', 'choices', 'answers', 'alternatives'], (v) => Array.isArray(v) && v.every(str));
    if (!qk || !ok) return null;
    const ak = pick(xs[0], ['answer', 'a', 'correct', 'correctIndex', 'correctAnswer', 'ans', 'solution', 'answerIndex'], (v) => v != null);
    const wk = pick(xs[0], ['explanation', 'why', 'explain', 'rationale', 'feedback', 'reason', 'hint'], (v) => typeof v === 'string');
    const L = (i) => String.fromCharCode(65 + i);
    const qs = xs.map((x, n) => {
      const opts = Array.isArray(x[ok]) ? x[ok].map(String) : [];
      const a = x[ak];
      const idx = (Array.isArray(a) ? a : [a]).map((v) => (typeof v === 'number' ? v
        : typeof v === 'string' ? (/^[A-Za-z]$/.test(v.trim()) && opts.length <= 26 ? v.trim().toUpperCase().charCodeAt(0) - 65
          : opts.findIndex((o) => o.trim().toLowerCase() === v.trim().toLowerCase())) : -1)).filter((i) => i >= 0 && i < opts.length);
      const why = wk && typeof x[wk] === 'string' ? x[wk].trim() : '';
      const name = uiId();
      const ans = idx.length ? `**Answer: ${idx.map((i) => `${L(i)}. ${escH(opts[i])}`).join('; ')}**${why ? ' — ' + escH(why) : ''}` : escH(why);
      return [
        '<div data-ui="q">', '', `**${n + 1}. ${escH(String(x[qk]).trim())}**`, '',
        ...opts.flatMap((o, i) => [`<label data-ui="opt"${idx.includes(i) ? ' data-ok="1"' : ''}><input type="radio" name="${name}"> <b>${L(i)}</b> ${escH(o)}</label>`, '']),
        ...(ans ? ['<div data-ui="why">', '', ans, '', '</div>'] : []),
        '</div>',
      ].join('\n');
    });
    return `<div class="gr-ui" data-ui="quiz">\n\n${qs.join('\n\n')}\n\n</div>`;
  };

  const PICTURE = /^(Async\w*|\w*Image\w*|\w*Photo\w*|Picture|image|img)$/;
  const KEEP = new Set(['br', 'sub', 'sup', 'kbd', 'u', 'mark', 'b', 'i', 'em', 'strong', 's', 'del', 'ins', 'small', 'a',
    'details', 'summary', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);
  const VOID = new Set(['br', 'hr', 'img', 'wbr', 'input', 'source']);
  const UIBLOCK = /^(box|row|column|col|stack|hstack|vstack|grid|grid-item|list|card|radio-group|checkbox-group|section|group|container|carousel|tabs|tab|panel|callout|div|p|ul|ol|blockquote|center)$/i;
  const ITEM = /^(list-item|li|radio|checkbox|option|choice|step)$/i;
  const DROP = /^(button|icon|spacer|input|textarea|select|svg|script|style|slider|switch|toggle|chart|video|audio|iframe|segmented-control|segmented|toggle-group|stepper|number-input|date-picker|color-picker|dropdown|combobox)$/i;
  const attrOf = (attrs, k) => {
    const m = new RegExp(`(?:^|\\s)${k}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:"([^"]*)"|'([^']*)')\\s*\\})`).exec(attrs || '');
    return m ? m[1] ?? m[2] ?? m[3] ?? m[4] : null;
  };
  // ChatGPT's UI components as HTML the reader can draw: <div data-ui="box|row|grid|…">
  // with data-* tokens (tone, size, align…) and a few CSS variables for its colours and
  // sizes, all checked here and again by the reader's sanitizer. Markdown inside stays
  // Markdown (each tag on its own line, blank lines around the text, so the Markdown
  // reader reads both).
  const ISLAND = /^(box|card|callout|row|hstack|vstack|stack|grid|radio-group|checkbox-group|panel)$/i;
  const UI_BOX = /^(box|card|callout|stack|vstack|column|col|section|group|container|panel|grid-item|center|carousel|tabs|tab)$/i;
  const UI_ROW = /^(row|hstack)$/i;
  const UI_OPTS = /^(radio-group|checkbox-group|select|options)$/i;
  const parseAttrs = (s = '') => {
    const out = Object.create(null);
    let j = 0;
    while (j < s.length) {
      j += /^\s*/.exec(s.slice(j))[0].length;
      if (j >= s.length) break;
      if (s[j] === '{') { const e = skipBalanced(s, j); if (e < 0) break; j = e; continue; } // {...spread}
      const a = /^[^\s=>/"'{}<]+/.exec(s.slice(j));
      if (!a) { j++; continue; }
      j += a[0].length;
      const eq = /^\s*=\s*/.exec(s.slice(j));
      if (!eq) { out[a[0]] = true; continue; }
      j += eq[0].length;
      const q = s[j];
      if (q === '"' || q === "'") { const e = s.indexOf(q, j + 1); if (e < 0) break; out[a[0]] = s.slice(j + 1, e).replace(/&quot;/g, '"'); j = e + 1; }
      else if (q === '{') {
        const e = skipBalanced(s, j);
        if (e < 0) break;
        const inner = s.slice(j + 1, e - 1).trim(), str = /^(["'])((?:(?!\1)[^\\]|\\.)*)\1$/.exec(inner);
        out[a[0]] = str ? unesc(str[2]) : inner;
        j = e;
      } else { const v = /^[^\s>]*/.exec(s.slice(j))[0]; out[a[0]] = v; j += v.length || 1; }
    }
    return out;
  };
  const uiColor = (v) => (typeof v === 'string' && (/^#[\da-f]{3,8}$/i.test(v) || /^(rgba?|hsla?)\([\d.,%\s/]+\)$/i.test(v)) ? v : null);
  const uiTok = (v) => (typeof v === 'string' && /^[a-z][\w-]{0,30}$/i.test(v) ? v.toLowerCase() : null);
  const uiLen = (v) => (typeof v === 'string' && /^\d+(\.\d+)?(px|%|em|rem)$/.test(v.trim()) ? v.trim() : /^\d+(\.\d+)?$/.test(String(v)) ? `${v}px` : null);
  const uiStep = (v) => (/^\d+(\.\d+)?$/.test(String(v)) ? `${+(Math.min(+v, 10) * 0.28).toFixed(2)}em` : null);
  const RADIUS = { none: '0', xs: '3px', sm: '5px', md: '8px', lg: '12px', xl: '16px', '2xl': '20px', full: '999px' };
  const uiAttrs = (kind, a, root, extra = '') => {
    const d = { ui: kind }, v = {};
    const bg = a.background ?? a.bg ?? a.fill;
    if (uiColor(bg)) v.bg = bg; else if (uiTok(bg)) d.bg = uiTok(bg);
    const col = a.color ?? a.tone ?? a.variant;
    if (uiColor(col)) v.fc = col; else if (uiTok(col)) d.tone = uiTok(col);
    if (a.border != null && a.border !== false && a.border !== 'false' && a.border !== 'none') {
      d.border = '1';
      const bc = typeof a.border === 'string' && (/color\s*:\s*["']([^"']+)["']/.exec(a.border)?.[1] || a.borderColor || a.border);
      if (uiColor(bc)) v.bd = bc;
    }
    if (uiColor(a.borderColor)) { d.border = '1'; v.bd = a.borderColor; }
    for (const k of ['size', 'weight', 'align', 'justify', 'direction']) if (uiTok(a[k])) d[k] = uiTok(a[k]);
    if (a.clip) d.clip = '1';
    if (a.tabularNums) d.nums = '1';
    if (uiStep(a.padding ?? a.p)) v.pad = uiStep(a.padding ?? a.p);
    if (uiStep(a.gap)) v.gap = uiStep(a.gap);
    if (uiLen(a.width)) v.w = uiLen(a.width);
    if (uiLen(a.height)) v.h = uiLen(a.height);
    if (RADIUS[a.radius] || (a.radius && uiLen(a.radius))) v.r = RADIUS[a.radius] || uiLen(a.radius);
    if (/^\d$/.test(String(a.columns ?? a.cols ?? ''))) v.cols = String(a.columns ?? a.cols);
    if (a.flex != null) d.grow = '1';
    const style = Object.entries(v).map(([k, x]) => `--${k}:${x}`).join(';');
    return `${root ? ' class="gr-ui"' : ''}${Object.entries(d).map(([k, x]) => ` data-${k}="${escH(x)}"`).join('')}${style ? ` style="${escH(style)}"` : ''}${extra}`;
  };
  // Icons by name (ChatGPT's are Lucide-style names) → a character in the text's colour.
  const ICONS = {
    'arrow-down': '↓', 'arrow-up': '↑', 'arrow-right': '→', 'arrow-left': '←', 'arrow-down-up': '⇅', 'arrow-up-down': '⇅',
    'arrow-left-right': '⇄', 'arrow-right-left': '⇄', 'move-down': '↓', 'move-right': '→', 'corner-down-right': '↳',
    'chevron-down': '⌄', 'chevron-up': '⌃', 'chevron-right': '›', 'chevron-left': '‹', 'chevrons-right': '»',
    check: '✓', 'check-circle': '✓', 'circle-check': '✓', 'check-square': '☑', x: '✕', 'x-circle': '✕', 'circle-x': '✕', close: '✕',
    plus: '+', minus: '−', equal: '=', 'alert-triangle': '⚠', 'triangle-alert': '⚠', warning: '⚠', 'alert-circle': '!', 'circle-alert': '!',
    info: 'ℹ', 'help-circle': '?', 'circle-help': '?', question: '?', star: '★', heart: '♥', flag: '⚑', bookmark: '🔖',
    database: '🗄', server: '🖥', cpu: '🖥', monitor: '🖥', laptop: '💻', smartphone: '📱', cloud: '☁', globe: '🌐', wifi: '📶',
    file: '📄', 'file-text': '📄', 'file-pdf': '📄', 'file-spreadsheet': '📊', 'file-image': '🖼', 'file-code': '📄', files: '🗂', folder: '📁',
    image: '🖼', camera: '📷', video: '🎬', music: '♪', mic: '🎤', search: '🔍', 'zoom-in': '🔍', filter: '⏷', settings: '⚙', cog: '⚙',
    wrench: '🔧', tool: '🔧', hammer: '🔨', factory: '🏭', building: '🏢', home: '⌂', 'map-pin': '📍', map: '🗺', compass: '🧭',
    lightbulb: '💡', zap: '⚡', bolt: '⚡', flame: '🔥', sparkles: '✨', sparkle: '✨', brain: '🧠', bot: '🤖', target: '◎', rocket: '🚀',
    clock: '🕒', timer: '⏱', calendar: '📅', hourglass: '⏳', history: '↺', refresh: '↻', 'rotate-ccw': '↺', 'rotate-cw': '↻', repeat: '🔁',
    user: '👤', users: '👥', 'user-check': '👤', mail: '✉', 'message-circle': '💬', 'message-square': '💬', phone: '☎', bell: '🔔',
    lock: '🔒', unlock: '🔓', key: '🔑', shield: '🛡', 'shield-check': '🛡', eye: '👁', link: '🔗', 'external-link': '↗', layers: '☰',
    list: '☰', 'list-checks': '☑', 'bar-chart': '📊', 'chart-bar': '📊', 'line-chart': '📈', 'chart-line': '📈', 'pie-chart': '◔',
    'trending-up': '↗', 'trending-down': '↘', activity: '〰', gauge: '◔', calculator: '🧮', book: '📖', 'book-open': '📖',
    'graduation-cap': '🎓', pencil: '✎', pen: '✎', edit: '✎', code: '⌨', terminal: '⌨', package: '📦', box: '📦', truck: '🚚',
    'shopping-cart': '🛒', 'dollar-sign': '$', 'credit-card': '💳', coins: '🪙', gift: '🎁', trophy: '🏆', award: '🏅', medal: '🏅',
    'thumbs-up': '👍', 'thumbs-down': '👎', smile: '☺', sun: '☀', moon: '☾', leaf: '🍃', droplet: '💧', thermometer: '🌡', 'git-branch': '⑂',
    workflow: '⇢', network: '⛓', puzzle: '🧩', play: '▶', pause: '⏸', stop: '■', circle: '○', dot: '•', square: '□',
  };
  const iconChar = (name) => {
    let k = String(name || '').toLowerCase().replace(/^(lucide-|icon-)/, '');
    for (let i = 0; i < 3 && k; i++) {
      if (ICONS[k]) return ICONS[k];
      k = k.replace(/-(filled|fill|outline|solid|2|alt|circle|square|small|big)$/, '');
    }
    const head = Object.keys(ICONS).find((x) => k.startsWith(x + '-'));
    return head ? ICONS[head] : '';
  };
  // Inline content (inside text, badges, rows' cells): its text on one line.
  const uiInline = (n) => {
    if (n.t === 'text') return n.v.replace(/\s*\n\s*/g, ' ');
    const lo = n.name.toLowerCase(), a = parseAttrs(n.attrs);
    const kids = () => n.kids.map(uiInline).join('');
    if (lo === 'icon') { const c = iconChar(a.name || a.icon); return c ? `<span${uiAttrs('icon', a, false)}>${c}</span>` : ''; }
    if (/^(text|title|heading|label|span|badge|tag|chip|pill|caption)$/.test(lo)) {
      const k = kids().trim();
      if (lo === 'caption') { a.color ??= 'secondary'; a.size ??= 'sm'; }
      if (!k || k.includes('\u0003')) return '';
      const kind = /^(badge|tag|chip|pill)$/.test(lo) ? 'badge' : lo === 'title' || lo === 'heading' ? 'title' : 'text';
      return `<span${uiAttrs(kind, a, false)}>${k}</span>`;
    }
    if (lo === 'link' || lo === 'a') { const h = a.href; return /^https?:/.test(h || '') ? `<a href="${escH(h)}">${kids().trim() || escH(host(h))}</a>` : kids(); }
    if (lo === 'entity') return escH(a.value || a.name || a.label || '') || kids();
    if (KEEP.has(lo) && !/^(table|thead|tbody|tr|th|td|details|summary|a)$/.test(lo)) return VOID.has(lo) ? `<${lo}>` : `<${lo}>${kids()}</${lo}>`;
    if (DROP.test(lo) || lo === 'divider') return '';
    return kids() || escH(typeof a.value === 'string' ? a.value : typeof a.label === 'string' ? a.label : '');
  };
  // A <WritingBlock> (a draft ChatGPT wrote for you to copy: a prompt, an email) is
  // Markdown of its own: kept as Markdown, its common indent removed, in a section of its
  // own (<div class="gr-writing">) so the reader draws its headings and lists as such.
  const rawText = (n) => (n.t === 'text' ? n.v : (n.kids || []).map(rawText).join(''));
  const writingMd = (v) => {
    const L = String(v || '').replace(/\r/g, '').replace(/^\s*\n|\s+$/g, '').split('\n');
    const ind = Math.min(...L.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)[0].length));
    return Number.isFinite(ind) ? L.map((l) => l.slice(ind)).join('\n').trim() : '';
  };
  const uiText = (v) => v.replace(/^[ \t]+/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  // Text next to text is one piece: a template's "**{p.title}**" arrives as three ("**",
  // the title, "**"), and read apart they'd be a stray ** on a line of its own each side.
  const joinText = (kids) => kids.reduce((xs, k) => { const l = xs[xs.length - 1]; if (k.t === 'text' && l?.t === 'text') xs[xs.length - 1] = { t: 'text', v: l.v + k.v }; else xs.push(k); return xs; }, []);
  // A table in a card (a purchase order's lines, a sheet's cells): a real table, each
  // cell its text on one line; the first row is the header when it's made of <th>.
  const uiTable = (n, a) => {
    const rows = [];
    const ROW = /^(tr|table-row)$/i, CELL = /^(td|th|table-cell|table-header-cell)$/i, HEAD = /^(th|table-header-cell)$/i;
    const walk = (x) => { for (const k of x.kids || []) if (k.t === 'tag') { if (ROW.test(k.name)) rows.push(k); else if (!CELL.test(k.name)) walk(k); } };
    walk(n);
    const cell = (c) => {
      const lo = HEAD.test(c.name) || (head && c.row === 0) ? 'th' : 'td', ca = parseAttrs(c.attrs);
      const span = ['colspan', 'colSpan'].map((k) => /^\d{1,2}$/.test(String(ca[k] ?? '')) && ` colspan="${ca[k]}"`).find(Boolean) || '';
      const al = uiTok(ca.align);
      return `<${lo}${span}${al ? ` data-align="${al}"` : ''}>${joinText(c.kids).map(uiInline).join('').replace(/\s+/g, ' ').trim()}</${lo}>`;
    };
    const cellsOf = (r) => r.kids.filter((c) => c.t === 'tag' && CELL.test(c.name));
    rows.splice(0, rows.length, ...rows.filter((r) => cellsOf(r).length));
    if (!rows.length) return '';
    // The header: a first row of <th>, or, in ChatGPT's own tables (<table-row>, which
    // mark no header), the first row, which it draws as one.
    const head = cellsOf(rows[0]).every((c) => HEAD.test(c.name)) || (/^table-row$/i.test(rows[0].name) && rows.length > 1 && !rows.some((r) => cellsOf(r).some((c) => HEAD.test(c.name))));
    cellsOf(rows[0]).forEach((c) => { c.row = 0; });
    // Columns of numbers and amounts line up on the right, as the chat drew them.
    const num = /^[-+−]?[₹$€£¥]?\s?[\d.,]+\s?(%|[kmb]|₹|\$|€)?$/i;
    const numCol = new Set();
    const bodyRows = (head ? rows.slice(1) : rows).map((r) => cellsOf(r).map((c) => rawText(c).trim()));
    for (let i = 0; bodyRows.length && i < Math.max(...bodyRows.map((r) => r.length)); i++) {
      const v = bodyRows.map((r) => r[i]).filter(Boolean);
      if (v.length && v.every((x) => num.test(x))) numCol.add(i);
    }
    const trs = rows.map((r) => cellsOf(r).map((c, i) => { const h = cell(c); return numCol.has(i) && !/data-align/.test(h) ? h.replace(/^<(t[dh])/, '<$1 data-align="end"') : h; }));
    cellsOf(rows[0]).forEach((c) => { delete c.row; });
    const body = (head ? trs.slice(1) : trs).map((r) => `<tr>${r.join('')}</tr>`).join('');
    return `\n\n<table${uiAttrs('table', a, false)}>${head ? `<thead><tr>${trs[0].join('')}</tr></thead>` : ''}<tbody>${body}</tbody></table>\n\n`;
  };
  const uiHtml = (n, root = false, ctx = {}) => {
    if (n.t === 'text') { const t = uiText(n.v); return t ? `\n\n${t}\n\n` : ''; }
    const lo = n.name.toLowerCase(), a = parseAttrs(n.attrs);
    const inner = () => joinText(n.kids).map((k) => uiHtml(k, false, ctx)).join('');
    const para = (html) => (html.trim() ? `\n\n${html.trim()}\n\n` : '');
    const div = (kind, body, extra = '') => `\n\n<div${uiAttrs(kind, a, root, extra)}>\n\n${body.trim()}\n\n</div>\n\n`;
    // ChatGPT draws a card framed and padded whatever its attributes say.
    if (lo === 'card') { if (a.border == null) a.border = true; a.padding ??= '3.5'; a.radius ??= 'lg'; }
    if (UI_ROW.test(lo)) {
      // A <spacer/> between its pieces pushes them to the two ends.
      if (!a.justify && n.kids.some((k) => k.t === 'tag' && /^spacer$/i.test(k.name))) a.justify = 'between';
      // Text next to text is one cell ("**{count}**" arrives as three pieces).
      const kids = joinText(n.kids);
      // A picture next to text (a logo beside its name and description) is a small icon,
      // as the chat drew it, not a full picture; a row of only pictures stays a gallery.
      const ONLY_PIC = /^(\[?!\[[^\]]*\]\([^)\s]+\)\]?(\([^)\s]+\))?\s*)+$/;
      const bodies = kids.map((k) => uiHtml(k, false, ctx).trim());
      const mixed = bodies.some((b) => b && ONLY_PIC.test(b)) && bodies.some((b) => b && !ONLY_PIC.test(b));
      const cells = kids.map((k, i) => {
        const body = bodies[i];
        const thumb = mixed && ONLY_PIC.test(body);
        const grow = thumb ? ' data-size="thumb"' : k.t === 'tag' && UI_BOX.test(k.name) ? ' data-grow="1"' : '';
        return body && `<div data-ui="cell"${grow}>\n\n${body}\n\n</div>`;
      }).filter(Boolean);
      return div('row', cells.join('\n\n'));
    }
    if (lo === 'grid') return div('grid', inner());
    if (lo === 'table') return uiTable(n, a);
    if (/^(table-row|tr)$/i.test(lo)) return uiTable({ kids: [n] }, a);
    if (UI_OPTS.test(lo)) {
      const name = uiId(), type = /checkbox/.test(lo) ? 'checkbox' : 'radio';
      const opts = n.kids.filter((k) => k.t === 'tag').map((k) => {
        const label = (parseAttrs(k.attrs).label || k.kids.map(uiInline).join('')).trim();
        return label ? `<label data-ui="opt"><input type="${type}" name="${name}"> ${label}</label>` : '';
      }).filter(Boolean);
      return opts.length ? div('options', opts.join('\n\n')) : '';
    }
    if (/^(radio|checkbox|option|choice)$/.test(lo)) {
      const label = (a.label || n.kids.map(uiInline).join('')).trim();
      return label ? para(`<label data-ui="opt"><input type="${lo === 'checkbox' ? 'checkbox' : 'radio'}" name="${uiId()}"> ${label}</label>`) : '';
    }
    if (UI_BOX.test(lo)) return div('box', inner());
    if (/^(divider|separator|hr)$/.test(lo)) return `\n\n<div${uiAttrs('divider', a, false)}></div>\n\n`;
    if (/^(list|ul|ol)$/.test(lo)) return '\n\n' + inner().trim() + '\n\n';
    if (/^(list-item|li|step)$/.test(lo)) { const k = n.kids.map(uiInline).join('').trim(); return k ? `\n- ${k}\n` : ''; }
    if (lo === 'img' && /^https?:/.test(a.src || '')) return para(`![${(a.alt || '').replace(/[[\]]/g, '')}](${a.src})`);
    if (PICTURE.test(n.name)) return pictures(`${n.attrs} ${n.kids.map((k) => (k.t === 'text' ? k.v : '')).join('')}`, ctx, n.raw);
    if (lo === 'writingblock') { const t = writingMd(n.kids.map(rawText).join('')); return t ? div('writing', t) : ''; }
    if (DROP.test(lo) && lo !== 'icon' && !(lo === 'button' && /^https?:/.test(a.href || ''))) return '';
    return para(uiInline(n));
  };

  // A picture component: the pictures when their addresses are in it, or when they were
  // found (ctx.found: what it shows → picture; ctx.imgs: the answer's pictures on the
  // page, in order), else a caption with what they show. ctx.want collects what it shows.
  const pictures = (tag, ctx, raw = '') => {
    const urls = [...tag.matchAll(/https?:\/\/[^\s"'<>\]})]+/g)].map((m) => m[0]);
    if (urls.length) return '\n\n' + urls.slice(0, 8).map((u) => `![](${u})`).join('\n\n') + '\n\n';
    const words = [];
    for (const m of tag.matchAll(/\b(quer(?:y|ies)|alt|caption|title|prompt|search|label)\s*=\s*(\{[\s\S]*?\}(?=\s+[\w-]+\s*=|\s*\/?>|\s*$)|"[^"]*"|'[^']*')/g)) {
      for (const q of m[2].matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) { const w = (q[1] ?? q[2]).trim(); if (w) words.push(w); }
    }
    const want = [...new Set(words)];
    const alt = (w) => (w || '').replace(/[[\]\n]/g, ' ');
    // What ChatGPT itself showed for this component (its pictures, and the pages they're from).
    const flatTag = (x) => x.replace(/\s+/g, ' ').trim();
    const g = ctx.gen && (ctx.gen.find((x) => !x.used && raw && flatTag(x.raw) === flatTag(raw)) ||
      ctx.gen.find((x) => !x.used && x.raw && want.some((w) => x.raw.includes(w))) || ctx.gen.find((x) => !x.used && !x.raw));
    if (g) {
      g.used = true;
      return '\n\n' + g.imgs.map((x, i) => {
        const img = `![${alt(want[i] || want[0])}](${x.src})`;
        return x.href ? `[${img}](${x.href})` : img;
      }).join('\n\n') + '\n\n';
    }
    ctx.want?.push(...want);
    const out = [], missing = [];
    for (const w of want.length ? want : ['']) {
      const f = w && ctx.found?.get(w);
      if (f) { out.push(`![${w.replace(/[[\]]/g, '')}](${f.src})`); continue; }
      const pool = ctx.imgs || [];
      const k = pool.findIndex((x) => x.alt && w && (x.alt.toLowerCase().includes(w.toLowerCase()) || w.toLowerCase().includes(x.alt.toLowerCase())));
      const hit = pool.splice(k >= 0 ? k : 0, pool.length ? 1 : 0)[0];
      if (hit) out.push(`![${w.replace(/[[\]]/g, '')}](${hit.src})`);
      else if (w) missing.push(w);
    }
    if (missing.length) out.push(`*Picture${missing.length > 1 ? 's' : ''}: ${missing.join(' · ')}*`);
    return out.length ? '\n\n' + out.join('\n\n') + '\n\n' : '';
  };

  // An inline drawing (<svg>) as ChatGPT writes it: often JSX, with React's attribute
  // names (fillOpacity, textAnchor…, which SVG ignores) and templates inside it
  // ({#each …}, x={5+i*87}, viewBox={`0 0 320 ${n*21}`}). Run them (state at its start
  // value), give the attributes their SVG names, and return plain SVG; '' when something
  // in it can't be worked out (a drawing with holes is worse than none).
  const SVG_CAMEL = new Set(['viewBox', 'preserveAspectRatio', 'gradientUnits', 'gradientTransform', 'patternUnits', 'patternContentUnits',
    'patternTransform', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'textLength', 'lengthAdjust', 'startOffset',
    'stdDeviation', 'pathLength', 'clipPathUnits', 'maskUnits', 'maskContentUnits', 'filterUnits', 'primitiveUnits', 'spreadMethod',
    'baseFrequency', 'numOctaves', 'kernelMatrix', 'tableValues', 'attributeName', 'repeatCount', 'keyTimes', 'keySplines', 'calcMode']);
  const svgTokens = (src) => {
    const toks = [];
    let text = '';
    const flush = () => { if (text) toks.push({ t: 'text', v: text }); text = ''; };
    for (let i = 0; i < src.length;) {
      if (src.startsWith('<!--', i)) { const e = src.indexOf('-->', i); i = e < 0 ? src.length : e + 3; continue; }
      const m = src[i] === '<' && /^<(\/?)([A-Za-z][\w.:-]*)/.exec(src.slice(i, i + 80));
      if (m) {
        let j = i + m[0].length;
        for (; j < src.length && src[j] !== '>'; j++) {
          if (src[j] === '"' || src[j] === "'") { const e = src.indexOf(src[j], j + 1); if (e < 0) return null; j = e; } else if (src[j] === '{') { const e = skipBalanced(src, j); if (e < 0) return null; j = e - 1; }
        }
        if (j >= src.length) return null;
        flush();
        const self = src[j - 1] === '/';
        toks.push({ t: 'tag', name: m[2], close: !!m[1], self, attrs: m[1] ? '' : src.slice(i + m[0].length, self ? j - 1 : j) });
        i = j + 1;
        continue;
      }
      if (src[i] === '{') {
        const e = skipBalanced(src, i);
        if (e < 0) return null;
        const inner = src.slice(i + 1, e - 1);
        flush();
        toks.push(/^[#:/@]/.test(inner) ? { t: 'dir', v: inner.trim() } : { t: 'expr', v: inner });
        i = e;
        continue;
      }
      text += src[i++];
    }
    flush();
    return toks;
  };
  const svgAttrs = (attrs) => {
    let out = '';
    for (const a of attrs.matchAll(/([^\s=/"'{}<>]+)(?:\s*=\s*("[^"]*"|'[^']*'|\{[\s\S]*?\}(?=\s|$)|[^\s"'{}<>]+))?/g)) {
      let [, k, v = ''] = a;
      if (/^on|^(key|ref|style)$/i.test(k) && (v.startsWith('{') || /^on/i.test(k))) continue; // handlers, React's own
      if (v.startsWith('{')) return null; // a value that couldn't be worked out
      if (k === 'className') k = 'class';
      else if (k === 'xlinkHref') k = 'href';
      else if (!SVG_CAMEL.has(k) && /[a-z][A-Z]/.test(k)) k = k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
      out += ` ${k}${v ? '=' + v : ''}`;
    }
    return out;
  };
  const svgDraw = (src, scope) => {
    const toks = svgTokens(src);
    if (!toks) return '';
    const literal = new Set(toks.filter((t) => t.t === 'text'));
    let flat;
    try { flat = runTemplate(nestTemplate(toks), initialView(scope), false); } catch { return ''; }
    let out = '';
    for (const t of flat) {
      if (t.t === 'text') {
        if (t.v.includes('\u0003') || (!literal.has(t) && /^\{[\s\S]*\}$/.test(t.v))) return ''; // unknown, or a value left as code
        out += literal.has(t) ? t.v : t.v.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
      } else if (t.t === 'tag') {
        if (t.close) { out += `</${t.name}>`; continue; }
        const a = svgAttrs(t.attrs || '');
        if (a == null) return '';
        out += `<${t.name}${a}${t.self ? '/>' : '>'}`;
      } else if (t.t === 'expr' || t.t === 'dir') return ''; // a directive the template didn't run
    }
    if (/\{[#/:@][a-z]/.test(out)) return '';
    // Shown as a picture, it doesn't get the page's font: ChatGPT draws its labels in sans.
    return /^<svg\b[^>]*\bfont-family=/.test(out) ? out : out.replace(/^<svg\b/, '<svg font-family="system-ui, -apple-system, Segoe UI, sans-serif"');
  };

  const uiToMd = (md, ctx = {}) => {
    if (!/<\/?[A-Za-z][\w.:-]*[\s/>]|\{[@#][a-z]/.test(md)) return md;
    // 1. Code and formulas aside, as placeholders.
    const kept = [];
    const keep = (s) => `\u0001${kept.push(s) - 1}\u0002`;
    const lines = md.split('\n'), noFence = [];
    for (let i = 0; i < lines.length; i++) {
      const f = lines[i].match(/^([ \t]*)(`{3,}|~{3,})/);
      if (!f) { noFence.push(lines[i]); continue; }
      let j = i + 1;
      while (j < lines.length && !new RegExp(`^[ \\t]*${f[2][0] === '`' ? '`' : '~'}{${f[2].length},}[ \\t]*$`).test(lines[j])) j++;
      const ind = f[1].length;
      noFence.push(keep(lines.slice(i, j + 1).map((l) => l.slice(Math.min(ind, l.match(/^[ \t]*/)[0].length))).join('\n')));
      i = j;
    }
    // A drawing (inline <svg>) stays whole, on its own, for the reader to show as a picture.
    // It is drawn where the template reaches it (it can use the template's data), so for
    // now it's a placeholder pointing at its source.
    const drawings = new Map(); // placeholder index → the drawing's source
    const scope = Object.create(GLOBALS);
    scope[INIT] = {};
    const draw = (src, sc) => { const d = svgDraw(src, sc); return d ? keep(d.replace(/\s*\n\s*/g, ' ')) : ''; };
    let s = noFence.join('\n')
      .replace(/<svg\b(?:[^>{]|\{[^}]*\})*>[\s\S]*?<\/svg>/gi, (m) => { const k = keep(''); drawings.set(+k.slice(1, -1), m); return '\n\n' + k + '\n\n'; })
      .replace(/(?<!\{\s*)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (m) => (/\n\s*\n/.test(m) ? m : keep(m))) // not a template string in an attribute={`…`}
      .replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)/g, (m) => (/<[A-Za-z/]/.test(m) ? m : keep(m)))
      .replace(/\$(?![\s$])[^$\n]+?\$/g, (m) => (/<[A-Za-z/]|\{[@#/:]/.test(m) ? m : keep(m)));

    // 2. Tokens: text, tags, and (when there are templates) {directives} and {expressions}.
    const TPL = /\{[@#][a-z]/.test(s);
    const toks = [];
    let text = '';
    const flush = () => { if (text) toks.push({ t: 'text', v: text }); text = ''; };
    for (let i = 0; i < s.length;) {
      const c = s[i];
      if (c === '\u0001') {
        const m = /^\u0001(\d+)\u0002/.exec(s.slice(i, i + 12));
        if (m && drawings.has(+m[1])) { flush(); toks.push({ t: 'svg', fill: (sc) => draw(drawings.get(+m[1]), sc) }); i += m[0].length; continue; }
      }
      if (c === '<') {
        const tag = scanTag(s, i);
        if (tag) { flush(); tag.own = /(^|\n)[ \t]*$/.test(s.slice(Math.max(0, i - 200), i)) || i === 0; toks.push(tag); i = tag.end; continue; }
      }
      if (c === '{' && TPL) {
        const e = skipBalanced(s, i);
        if (e > 0) {
          const inner = s.slice(i + 1, e - 1);
          if (/^[#:/@]/.test(inner)) { flush(); toks.push({ t: 'dir', v: inner.trim() }); i = e; continue; }
          if (/^\s*[\w$("'`[!-]/.test(inner) && !/\\|\n\s*\n/.test(inner)) { flush(); toks.push({ t: 'expr', v: inner }); i = e; continue; }
        }
      }
      text += c;
      i++;
    }
    flush();

    // 3. Templates: run them.
    const flat = TPL ? runTemplate(nestTemplate(toks), scope, false) : toks.map((t) => (t.t === 'svg' ? { t: 'text', v: t.fill(scope) } : t));

    // 4. Tags → a tree → Markdown.
    const root = { kids: [] }, stack = [root];
    for (const t of flat) {
      const top = stack[stack.length - 1];
      if (t.t !== 'tag') { top.kids.push(t); continue; }
      if (t.close) {
        const k = stack.findLastIndex((x, i) => i && x.name.toLowerCase() === t.name.toLowerCase());
        if (k > 0) stack.length = k;
        continue;
      }
      const el = { ...t, kids: [] };
      top.kids.push(el);
      if (!t.self && !VOID.has(t.name.toLowerCase())) stack.push(el);
    }
    const plain = (n) => (n.t === 'text' ? n.v : (n.kids || []).map(plain).join(''));
    const render = (n, depth) => {
      if (n.t === 'text') return depth ? n.v.replace(/\n[ \t]+/g, '\n') : n.v;
      const kids = () => n.kids.map((k) => render(k, depth + 1)).join('');
      const N = n.name, lo = N.toLowerCase();
      if (lo === 'img' && attrOf(n.attrs, 'src')) return `![${(attrOf(n.attrs, 'alt') || '').replace(/[[\]]/g, '')}](${attrOf(n.attrs, 'src')})`;
      if (PICTURE.test(N)) return pictures(`${n.attrs} ${plain(n)}`, ctx, n.raw);
      // A card, a row, a grid, a poll: drawn as it was (an island of HTML the reader keeps
      // whole), unless it holds so much prose that it reads better as plain paragraphs.
      if (ISLAND.test(lo) && !ctx.flat && plain(n).replace(/\u0001\d+\u0002/g, ' x ').trim().length < 2400) return '\n\n' + uiHtml(n, true, ctx) + '\n\n';
      if (lo === 'writingblock') { const t = writingMd(n.kids.map((k) => (k.t === 'text' ? k.v : render(k, depth + 1))).join('')); return t ? `\n\n<div class="gr-writing">\n\n${t}\n\n</div>\n\n` : ''; }
      if (DROP.test(lo)) return '';
      if (lo === 'title' || lo === 'heading') return `\n\n**${kids().trim()}**\n\n`;
      if (lo === 'badge' || lo === 'tag' || lo === 'chip') { const k = kids().trim(); return k && !k.includes('\u0003') ? ` \`${k}\` ` : ''; }
      if (ITEM.test(lo)) { const k = (attrOf(n.attrs, 'label') || kids()).trim(); return k ? `\n- ${k.replace(/\n+/g, ' ')}\n` : ''; }
      if (/^(divider|separator|hr)$/.test(lo)) return '\n\n';
      if (lo === 'link' && attrOf(n.attrs, 'href')) return `[${kids().trim()}](${attrOf(n.attrs, 'href')})`;
      if (lo === 'entity' || (!n.kids.length && n.self && /^[A-Z]/.test(N) && attrOf(n.attrs, 'value'))) return attrOf(n.attrs, 'value') || attrOf(n.attrs, 'name') || '';
      if (KEEP.has(N)) return VOID.has(N) ? `<${N}>` : `<${N}${/[{}]/.test(n.attrs) ? '' : n.attrs}>${kids()}</${N}>`;
      if (UIBLOCK.test(lo)) return '\n\n' + kids() + '\n\n';
      const k = kids();
      return n.own && /\S/.test(k) && !/\n/.test(k.trim()) ? '\n\n' + k.trim() + '\n\n' : n.own ? '\n' + k + '\n' : k;
    };
    let out = root.kids.map((k) => render(k, 0)).join('');
    // 5. Code and formulas back.
    for (let n = 0; n < 3 && /\u0001\d+\u0002/.test(out); n++) out = out.replace(/\u0001(\d+)\u0002/g, (_, i) => kept[i]);
    return out.replace(/\u0003/g, '').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  };

  // <name attr="…" attr={…}> at s[i], or null when it isn't a tag (a < in prose).
  const scanTag = (s, i) => {
    const m = /^<(\/?)([A-Za-z][\w.:-]*)/.exec(s.slice(i, i + 80));
    if (!m) return null;
    const name = m[2];
    let j = i + m[0].length;
    if (m[1]) { const k = /^\s*>/.exec(s.slice(j, j + 40)); return k ? { t: 'tag', name, close: true, end: j + k[0].length } : null; }
    const start = j;
    let bare = false;
    for (;;) {
      const ws = /^\s*/.exec(s.slice(j, j + 400))[0];
      if (/\n[ \t]*\n/.test(ws)) return null;
      j += ws.length;
      if (j >= s.length) return null;
      if (s[j] === '>' || s.startsWith('/>', j)) {
        const self = s[j] === '/';
        // An unknown lowercase name with bare words after it is prose ("if a<b then c>d").
        const known = KEEP.has(name) || VOID.has(name) || /[A-Z]|-/.test(name) || UIBLOCK.test(name) || ITEM.test(name) || DROP.test(name) || PICTURE.test(name) ||
          /^(text|title|heading|badge|tag|chip|divider|separator|link|writingblock)$/i.test(name);
        if (bare && !(known && !KEEP.has(name))) return null;
        if (!known && !/^[a-z]{2,}$/.test(name)) return null;
        // No attributes and never closed: a word in angle brackets (Vec<T>), not a tag.
        if (!self && start === j - ws.length && !VOID.has(name) && !s.includes(`</${name}`, j)) return null;
        return { t: 'tag', name, attrs: s.slice(start, j), self, end: j + (self ? 2 : 1), raw: s.slice(i, j + (self ? 2 : 1)) };
      }
      if (!ws && j > start) return null;
      if (s[j] === '{') { const e = skipBalanced(s, j); if (e < 0) return null; j = e; continue; }
      const a = /^[^\s=>/"'{}<]+/.exec(s.slice(j, j + 100));
      if (!a) return null;
      j += a[0].length;
      const eq = /^\s*=\s*/.exec(s.slice(j, j + 40));
      if (!eq) { bare = true; continue; }
      j += eq[0].length;
      const q = s[j];
      if (q === '"' || q === "'") { const e = s.indexOf(q, j + 1); if (e < 0) return null; j = e + 1; }
      else if (q === '{') { const e = skipBalanced(s, j); if (e < 0) return null; j = e; }
      else { const v = /^[^\s>]+?(?=\/?>|\s)/.exec(s.slice(j, j + 200)); if (!v) return null; j += v[0].length; }
    }
  };

  // Tokens → blocks: {#each}…{/each}, {#if}…{:else if}…{:else}…{/if}, others transparent.
  const nestTemplate = (toks) => {
    const root = { kids: [] }, stack = [root];
    for (const t of toks) {
      const top = stack[stack.length - 1];
      if (t.t !== 'dir') { (top.cur || top.kids).push(t); continue; }
      const m = /^([#:/@])(\w+)\s*([\s\S]*)$/.exec(t.v);
      if (!m) continue;
      const [, sig, word, rest] = m;
      if (sig === '#') {
        const b = { t: word, head: rest, kids: [], branches: word === 'if' ? [{ cond: rest, kids: [] }] : null };
        if (b.branches) b.cur = b.branches[0].kids;
        (top.cur || top.kids).push(b);
        stack.push(b);
      } else if (sig === ':' && stack.length > 1) {
        if (top.branches) {
          const cond = /^if\s+([\s\S]*)$/.exec(rest);
          top.branches.push({ cond: word === 'else' && cond ? cond[1] : word === 'else' ? null : rest, kids: [] });
          top.cur = top.branches[top.branches.length - 1].kids;
        } else { top.elseKids = []; top.cur = top.elseKids; }
      } else if (sig === '/') {
        const k = stack.findLastIndex((x, i) => i && x.t === word);
        if (k > 0) stack.length = k;
      } else (top.cur || top.kids).push({ t: '@', word, v: rest });
    }
    return root.kids;
  };
  const show = (v) => (v == null || typeof v === 'function' || typeof v === 'symbol' ? '' : Array.isArray(v) ? v.filter((x) => typeof x !== 'object').join(', ')
    : typeof v === 'object' ? '' : String(v));
  // strict: something unknown (what you'd click) drops the whole branch (throws NOPE).
  const runTemplate = (nodes, scope, strict) => {
    const out = [];
    const val = (src) => { try { return { v: jsEval(src, scope) }; } catch (e) { if (strict) throw NOPE; return e === NOPE ? { nope: true } : null; } };
    for (const n of nodes) {
      if (n.t === 'text') out.push(n);
      else if (n.t === 'svg') out.push({ t: 'text', v: n.fill(scope) }); // a drawing, with the data it's drawn from
      else if (n.t === 'tag') {
        if (n.close || !/=\s*\{/.test(n.attrs)) { out.push(n); continue; }
        // Attribute values the loop knows (label={opt}) become plain strings.
        let a = '', i = 0;
        const src = n.attrs;
        while (i < src.length) {
          const m = /=\s*\{/.exec(src.slice(i));
          if (!m) { a += src.slice(i); break; }
          const at = i + m.index + m[0].length - 1, e = skipBalanced(src, at);
          if (e < 0) { a += src.slice(i); break; }
          let v = null;
          try { v = jsEval(src.slice(at + 1, e - 1), scope); } catch { /* leave it */ }
          a += src.slice(i, at) + (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? `"${String(v).replace(/"/g, '&quot;')}"` : src.slice(at, e));
          i = e;
        }
        out.push({ ...n, attrs: a });
      } else if (n.t === 'expr') {
        let r = val(n.v);
        // A value shown as text ({count}): what it starts as, like the drawings. (Whether
        // something is shown at all, {#if}, still never assumes a click.)
        if (r?.nope && scope[INIT]) { try { r = { v: jsEval(n.v, initialView(scope)) }; } catch { /* still unknown */ } }
        if (r?.nope) out.push({ t: 'text', v: '\u0003' });
        else if (r) out.push({ t: 'text', v: show(r.v) });
        else if (!/[.([]/.test(n.v)) out.push({ t: 'text', v: `{${n.v}}` }); // braces in prose
      } else if (n.t === '@') {
        if (n.word === 'body' || n.word === 'const') runBody(n.word === 'const' ? 'const ' + n.v : n.v, scope);
        else if (n.word === 'html') { const r = val(n.v); if (r) out.push({ t: 'text', v: show(r.v) }); }
      } else if (n.t === 'each') {
        const m = /^([\s\S]+?)\s+as\s+([\w$]+|\[[^\]]*\]|\{[^}]*\})\s*(?:,\s*([\w$]+))?\s*(?:\([^)]*\))?\s*$/.exec(n.head);
        const r = m && val(m[1]);
        const xs = r && Array.isArray(r.v) ? r.v : r && r.v && typeof r.v === 'object' ? Object.values(r.v) : null;
        if (!xs) { if (n.elseKids) out.push(...runTemplate(n.elseKids, scope, strict)); continue; }
        const quiz = quizMd(xs);
        if (quiz) { out.push({ t: 'text', v: `\n\n${quiz}\n\n` }); continue; }
        if (!xs.length && n.elseKids) out.push(...runTemplate(n.elseKids, scope, strict));
        xs.slice(0, 200).forEach((x, i) => {
          const sc = Object.create(scope);
          if (/^[[{]/.test(m[2])) {
            const names = m[2].replace(/[[\]{}]/g, '').split(',').map((y) => y.trim()).filter(Boolean);
            names.forEach((k, j) => { sc[k] = m[2][0] === '[' ? x?.[j] : x?.[k]; });
          } else sc[m[2]] = x;
          if (m[3]) sc[m[3]] = i;
          try { out.push(...runTemplate(n.kids, sc, strict)); } catch (e) { if (strict) throw e; }
        });
      } else if (n.t === 'if') {
        let chosen = null, unknown = false;
        for (const b of n.branches) {
          if (b.cond == null) { chosen = b; break; }
          let c;
          try { c = jsEval(b.cond, scope); } catch { unknown = true; break; }
          if (c) { chosen = b; break; }
        }
        if (!unknown) { if (chosen) out.push(...runTemplate(chosen.kids, scope, strict)); continue; }
        if (strict) throw NOPE;
        // Shown only after a click: if it is a plain "show more" (no else), show it when
        // it doesn't depend on what was clicked; otherwise leave it out.
        if (n.branches.length === 1) { try { out.push(...runTemplate(n.branches[0].kids, scope, true)); } catch { /* depends on clicks */ } }
      } else if (n.kids) out.push(...runTemplate(n.kids, scope, strict)); // {#key} and others
    }
    return out;
  };

  // Sources an answer cites, as small links after the sentence.
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  const escA = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const cite = (items) => {
    const seen = new Set(), out = [];
    for (const it of items) {
      const u = it?.url;
      if (!/^https?:/.test(u || '') || seen.has(u)) continue;
      seen.add(u);
      out.push(`<a href="${escA(u)}">${escA(String(it.attribution || it.source || host(u) || 'source').slice(0, 40))}</a>`);
    }
    return out.length ? `<sup>${out.slice(0, 4).join(' ')}</sup>` : '';
  };

  // A shared ChatGPT link (/share/…) has no API to ask: the conversation is in the page
  // itself, as React Router's "turbo-stream" (a flat list where objects and arrays hold
  // the positions of their keys and values), in the page's <script> tags. Read from there
  // (or from the page fetched again, if they're gone), decoded, and searched for the
  // object that looks like a conversation.
  const sharedConversation = async () => {
    const pull = (html) => {
      let out = '';
      for (const m of html.matchAll(/streamController\.enqueue\(("(?:[^"\\]|\\.)*")\)/g)) { try { out += JSON.parse(m[1]); } catch { /* not a string */ } }
      return out;
    };
    let raw = pull([...document.scripts].map((s) => s.textContent).join('\n'));
    if (!raw) raw = pull(await (await fetch(location.href, { credentials: 'include' })).text());
    const flat = JSON.parse(raw.split('\n')[0]);
    const SPECIAL = { '-1': undefined, '-2': NaN, '-3': -Infinity, '-4': -0, '-5': null, '-6': Infinity, '-7': undefined };
    const memo = new Map();
    const at = (i) => {
      if (i < 0) return SPECIAL[i];
      if (memo.has(i)) return memo.get(i);
      const v = flat[i];
      if (v === null || typeof v !== 'object') { memo.set(i, v); return v; }
      if (Array.isArray(v)) {
        if (typeof v[0] === 'string') { const d = v[0] === 'D' ? new Date(v[1]) : null; memo.set(i, d); return d; } // dates, promises, maps…
        const a = [];
        memo.set(i, a);
        for (const x of v) a.push(at(x));
        return a;
      }
      const o = {};
      memo.set(i, o);
      for (const k in v) { const key = at(+k.slice(1)); if (typeof key === 'string' && !BAD.test(key)) o[key] = at(v[k]); }
      return o;
    };
    const seen = new Set();
    const find = (v, d) => {
      if (!v || typeof v !== 'object' || d > 12 || seen.has(v)) return null;
      seen.add(v);
      if (v.mapping && typeof v.mapping === 'object' && v.current_node) return v;
      for (const x of Object.values(v)) { const r = find(x, d + 1); if (r) return r; }
      return null;
    };
    return find(at(0), 0);
  };

  const gpt = /^(chatgpt\.com|chat\.openai\.com)$/.test(location.hostname) && location.pathname.match(/\/(c|share)\/([\w-]{20,})/);
  let gptDbg = null;
  if (gpt) {
    try {
      const shared = gpt[1] === 'share';
      let sess = null;
      try { sess = await (await fetch('/api/auth/session', { credentials: 'include' })).json(); } catch { /* signed out: fine for a shared link */ }
      const auth = sess?.accessToken ? { Authorization: `Bearer ${sess.accessToken}` } : {};
      const api = (u) => fetch(u, { credentials: 'include', headers: auth });
      let j;
      if (shared) {
        // Newer share pages no longer carry the conversation (their stream has only the
        // sidebar): then ask for it, as the page itself does, with your sign-in if any.
        try { j = await sharedConversation(); } catch { /* no stream, or not one we read */ }
        if (!j?.mapping) {
          const r = await api(`/backend-api/share/${gpt[2]}`);
          if (r.ok) j = await r.json();
        }
        if (!j?.mapping) throw new Error('share: no conversation in the page');
      } else {
        const r = await api(`/backend-api/conversation/${gpt[2]}`);
        if (!r.ok) throw new Error('api ' + r.status);
        j = await r.json();
      }
      const conv = j.conversation_id || gpt[2];
      const chain = [];
      for (let id = j.current_node; id && j.mapping?.[id]; id = j.mapping[id].parent) chain.unshift(j.mapping[id].message);
      // ChatGPT marks citations, entities and image results in the text with private-use
      // characters (citeturn0search3); what they stand for is in the
      // message's content_references. Citations become small links to their sources,
      // image results the pictures, entities their name; anything else goes.
      const refMd = (r) => {
        const imgs = (r.images || []).map((x) => x?.image_result || x).filter(Boolean);
        if (imgs.length) {
          const list = imgs.slice(0, 8).map((x) => ({ src: x.thumbnail_url || x.content_url || x.image_url || x.url, alt: x.title || '' })).filter((x) => /^https?:/.test(x.src || ''));
          if (list.length) return '\n\n' + list.map((x) => `![${x.alt.replace(/[[\]\n]/g, ' ')}](${x.src})`).join('\n\n') + '\n\n';
        }
        if (r.type === 'entity' || r.name) { if (typeof r.name === 'string' && r.name) return r.name; }
        const items = [...(r.items || []), ...(r.items || []).flatMap((x) => x?.supporting_websites || []), ...(r.sources || []), ...(r.url ? [r] : [])];
        if (items.length) return cite(items);
        if (/footnote|hidden|attribution/.test(r.type || '')) return '';
        return typeof r.alt === 'string' && !/[-]/.test(r.alt) && r.alt.length < 300 ? r.alt : '';
      };
      const unmark = (s, m) => {
        for (const r of m?.metadata?.content_references || []) {
          if (!r?.matched_text || !s.includes(r.matched_text)) continue;
          // Some references point at ordinary text the page draws its own way: a code
          // block (client_defined_widget), a suggested follow-up. That text stays as it is;
          // only ChatGPT's private markers are replaced.
          const marker = /[-【]/.test(r.matched_text);
          if (!marker && (r.type === 'client_defined_widget' || /^```|^~~~/.test(r.matched_text))) continue;
          let md = '';
          try { md = refMd(r); } catch { /* an unfamiliar kind: drop the marker */ }
          if (!md && !marker) continue;
          s = s.split(r.matched_text).join(md);
        }
        return s
          .replace(/entity(\[[\s\S]*?\])/g, (_, a) => { try { const v = JSON.parse(a); return typeof v[1] === 'string' ? v[1] : ''; } catch { return ''; } })
          .replace(/[ \t]*[^]*/g, '')
          .replace(/[-]/g, '')
          .replace(/【[^【】\n]{0,80}†[^【】\n]{0,80}】/g, '') // the older form: 【4†source】
          .replace(/\b(?:cite|filecite|navlist|image_group)(?:turn\d+[a-z]+\d+)+/g, ''); // markers whose characters were lost
      };
      // What you typed, without what the app put around it: the desktop app starts a
      // prompt with context blocks (<in-app-browser-context …>…</in-app-browser-context>,
      // what the side browser shows), then "## My request:" and your words.
      const ownWords = (t) => {
        const s = t.replace(/^\s*(?:<([a-z][\w-]*[-_]context)\b[^>]*>[\s\S]*?<\/\1>\s*)+/i, '');
        if (s === t) return t;
        return s.replace(/^\s*#{1,6}[ \t]*My request:?[ \t]*\n/i, '').trim();
      };
      const textOf = (m) => unmark(m?.content?.content_type === 'text' || m?.content?.content_type === 'multimodal_text'
        ? (m.content.parts || []).filter((p) => typeof p === 'string').join('\n\n') : '', m).trim();
      // Pictures ChatGPT looked up while drawing an answer are only on the page: the
      // answer's own pictures, in order, for its picture components to use.
      // A message on the page: data-message-id, or since ChatGPT's late-2026 redesign
      // data-chatgpt-selection-message-id / data-dil-source-message-id.
      const msgEl = (id) => {
        if (!id) return null;
        try {
          const q = CSS.escape(id);
          return document.querySelector(`[data-message-id="${q}"], [data-chatgpt-selection-message-id="${q}"], [data-dil-source-message-id="${q}"]`);
        } catch { return null; }
      };
      const pageImages = (id) => {
        const el = msgEl(id);
        if (!el) return [];
        const seen = new Set();
        return [...el.querySelectorAll('img')].filter((img) => {
          const src = img.currentSrc || img.getAttribute('src') || '';
          const r = img.getBoundingClientRect();
          if (!/^(https?:|blob:|data:image\/)/.test(src) || seen.has(src) || img.closest('[class*="avatar"], [class*="favicon"]')) return false;
          if (Math.max(img.naturalWidth, r.width) < 72 || Math.max(img.naturalHeight, r.height) < 48) return false;
          seen.add(src);
          return true;
        }).map((img) => ({ src: new URL(img.currentSrc || img.getAttribute('src'), location.href).href, alt: (img.alt || '').trim() }));
      };
      // Finding them: (1) on the page, after scrolling each answer into view (ChatGPT draws
      // and loads its pictures as they come on screen), then put back where it was;
      // (2) for any still missing, ChatGPT's own picture search, the same request the
      // page made for them (read from the browser's list of what the page loaded), with
      // the other queries put in. Pictures from chatgpt.com itself come along as data.
      const findPictures = async (looks, api) => {
        if (!looks.length) return;
        const until = Date.now() + 9000;
        const wait = async (ok, ms) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 150)); };
        const scrollers = new Map();
        for (const l of looks) {
          l.imgs = pageImages(l.id);
          if (l.imgs.length >= l.want.length || Date.now() > until) continue;
          const el = msgEl(l.id);
          if (!el) continue;
          for (let p = el.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight + 10 && !scrollers.has(p)) scrollers.set(p, p.scrollTop);
          el.scrollIntoView({ block: 'center' });
          await wait(() => pageImages(l.id).length >= l.want.length, 1600);
          l.imgs = pageImages(l.id);
        }
        for (const [p, top] of scrollers) p.scrollTop = top;
        const missing = looks.flatMap((l) => l.want.slice(l.imgs.length));
        const all = looks.flatMap((l) => l.want);
        const search = missing.length ? searchLike(all) : null;
        const found = new Map();
        if (search) {
          await Promise.all([...new Set(missing)].slice(0, 16).map(async (q) => {
            try {
              const r = await Promise.race([api(search(q)), new Promise((_, no) => setTimeout(no, 5000))]);
              if (!r.ok) return;
              const hit = imagesIn(await r.text())[0];
              if (hit) found.set(q, hit);
            } catch { /* not found */ }
          }));
        }
        // Pictures served by chatgpt.com need your sign-in: fetched here, passed on as data.
        const local = (x) => { try { return new URL(x.src).origin === location.origin; } catch { return false; } };
        const inline = async (x) => {
          if (!local(x)) return;
          try {
            const b = await Promise.race([fetch(x.src, { credentials: 'include' }).then((r) => r.blob()), new Promise((_, no) => setTimeout(no, 5000))]);
            if (b.type.startsWith('image/') && b.size < 6e6) x.src = await blobData(b);
          } catch { /* the address will do */ }
        };
        await Promise.all([...found.values(), ...looks.flatMap((l) => l.imgs)].slice(0, 32).map(inline));
        for (const l of looks) { l.found = new Map(l.want.filter((q) => found.has(q)).map((q) => [q, found.get(q)])); }
      };
      // The picture search the page made: a request to chatgpt.com with one of these
      // queries in its address. A function from a query to the same request for it.
      const searchLike = (queries) => {
        for (const e of performance.getEntriesByType('resource')) {
          if (!/fetch|xmlhttprequest/.test(e.initiatorType)) continue;
          let u;
          try { u = new URL(e.name); } catch { continue; }
          if (u.origin !== location.origin) continue;
          for (const q of queries) {
            for (const plus of [false, true]) {
              const enc = (x) => (plus ? encodeURIComponent(x).replace(/%20/g, '+') : encodeURIComponent(x));
              const k = e.name.indexOf(enc(q));
              if (k >= 0 && enc(q).length > 2) return (x) => e.name.slice(0, k) + enc(x) + e.name.slice(k + enc(q).length);
            }
          }
        }
        return null;
      };
      // Pictures in a search's answer (JSON, or a stream of JSON lines), in order.
      const imagesIn = (text) => {
        const docs = [];
        try { docs.push(JSON.parse(text)); } catch {
          for (const line of text.split('\n')) { try { docs.push(JSON.parse(line.replace(/^data:\s*/, ''))); } catch { /* not JSON */ } }
        }
        const out = [];
        const IMG = /\.(jpe?g|png|webp|gif|avif)(\?|$)/i;
        const walk = (v, d) => {
          if (d > 8 || out.length >= 8 || !v || typeof v !== 'object') return;
          if (Array.isArray(v)) { v.forEach((x) => walk(x, d + 1)); return; }
          const src = [v.thumbnail_url, v.content_url, v.image_url, v.thumbnail, v.src, IMG.test(v.url || '') ? v.url : null]
            .find((x) => typeof x === 'string' && /^(https?:|\/)/.test(x));
          if (src) out.push({ src: new URL(src, location.href).href, alt: String(v.title || v.alt || '').trim() });
          else Object.values(v).forEach((x) => walk(x, d + 1));
        };
        docs.forEach((x) => walk(x, 0));
        return out;
      };
      // The pictures ChatGPT found for an answer's picture components, as it keeps them
      // with the message (metadata.genui_components: the component's own text, and the
      // addresses it may show: each picture, often twice in two sizes, and the pages they
      // come from). These are public addresses: shown as they are, each linked to its page.
      const genOf = (m) => {
        const src = (m?.content?.parts || []).filter((p) => typeof p === 'string').join('\n\n');
        const isImg = (u) => /^https:\/\/images\.openai\.com\//.test(u) || /\.(png|jpe?g|webp|gif|avif)(\?|$)/i.test(u);
        // Your own chats keep them elsewhere: model_dil_v2.appData.opGenui.componentResults,
        // one result per component in the order they appear (no text to match, so in order).
        const results = Object.values(m?.metadata?.model_dil_v2?.appData?.opGenui?.componentResults || {});
        if (!(m?.metadata?.genui_components || []).length && results.length) {
          return results.filter((r) => Array.isArray(r?.state?.images) && r.state.images.length).map((r) => ({
            raw: '', used: false,
            imgs: r.state.images.slice(0, 8).map((x) => ({ src: x.content_url || x.thumbnail_url || '', href: /^https?:/.test(x.url || '') ? x.url : '' }))
              .filter((x) => /^https:\/\//.test(x.src)),
          })).filter((g) => g.imgs.length);
        }
        return (m?.metadata?.genui_components || []).filter((g) => /image|photo|picture/i.test(g?.type || '')).map((g) => {
          const urls = (g.safe_urls || []).map((u) => (typeof u === 'string' ? u : u?.url)).filter((u) => /^https:\/\//.test(u || ''));
          const imgs = urls.filter(isImg), pages = urls.filter((u) => !isImg(u));
          const big = imgs.filter((u) => /[?&]purpose=fullsize\b/.test(u));
          const pick = [...new Set(big.length ? big : imgs)];
          return { raw: src.slice(g.start_index ?? 0, g.end_index ?? 0), used: false, imgs: pick.slice(0, 8).map((u, i) => ({ src: u, href: pages[i] || '' })) };
        }).filter((g) => g.imgs.length);
      };
      const imagesOf = (m) => [
        ...(m?.content?.parts || []).filter((p) => p?.content_type === 'image_asset_pointer' && p.asset_pointer).map((p) => p.asset_pointer),
        ...(m?.metadata?.aggregate_result?.messages || []).filter((x) => x?.image_url).map((x) => x.image_url), // charts from code
      ];
      const turns = [], docs = [], pending = []; // pending: [turn, 'images'|'answers', pointer]
      const looks = []; // answers with pictures to find: { list, at, raw, id, want }
      let cur = null;
      const turn = () => { if (!turns.length) turns.push({ prompt: '', answers: [] }); return turns.length - 1; };
      const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
      for (const m of chain) {
        if (!m) continue;
        const role = m.author?.role, to = m.recipient || 'all';
        if (role === 'user') {
          if (m.metadata?.is_visually_hidden_from_conversation) continue;
          const t = ownWords(textOf(m)), imgs = imagesOf(m);
          if (!t && !imgs.length) continue;
          turns.push({ prompt: t, answers: [], images: [] });
          imgs.forEach((p) => pending.push([turns.length - 1, 'images', p]));
        } else if (role === 'assistant' && to === 'all') {
          if (m.metadata?.is_visually_hidden_from_conversation) continue;
          const raw = textOf(m);
          // Pictures to look for: what the answer's picture components show and ChatGPT
          // didn't keep with the message (a dry run collects them, templates included);
          // they're found after this loop.
          const want = [];
          if (/<\w*(Image|Photo|Picture)|<img\b/i.test(raw)) uiToMd(raw, { want, gen: genOf(m) });
          if (want.length) { const a = turns[turn()].answers; a.push(''); looks.push({ list: a, at: a.length - 1, raw, id: m.id, want: [...new Set(want)], gen: () => genOf(m) }); }
          else { const t = uiToMd(raw, { gen: genOf(m) }); if (t) turns[turn()].answers.push(t); }
        } else if (role === 'assistant' && /^canmore\.create_textdoc$/.test(to)) {
          const c = json(m.content?.text || m.content?.parts?.[0] || '');
          if (!c) continue;
          const type = String(c.type || 'document');
          cur = { title: c.name, content: c.content || '', kind: type === 'document' ? 'markdown' : 'code',
            lang: (type.split('/')[1] || '').replace(/^react$/, 'jsx'), id: null, from: turn(), at: turn() };
          docs.push(cur);
        } else if (role === 'assistant' && /^canmore\.update_textdoc$/.test(to) && cur) {
          for (const u of json(m.content?.text || '')?.updates || []) {
            try { cur.content = cur.content.replace(new RegExp(u.pattern, u.multiple ? 'gs' : 's'), () => u.replacement); } catch { /* a pattern JS can't read */ }
          }
          cur.at = turn();
        } else if (role === 'tool') {
          const id = m.metadata?.canvas?.textdoc_id;
          if (id && cur && /^canmore\./.test(m.author?.name || '')) cur.id ??= id;
          imagesOf(m).forEach((p) => pending.push([turn(), 'answers', p])); // generated images
        }
      }
      // The canvases as ChatGPT keeps them now (covers edits made by hand in the canvas).
      try {
        if (shared) throw new Error('a shared link: the replayed versions');
        const td = await Promise.race([api(`/backend-api/conversation/${conv}/textdocs`).then((x) => (x.ok ? x.json() : null)), new Promise((res) => setTimeout(() => res(null), 3000))]);
        for (const d of Array.isArray(td) ? td : td?.textdocs || []) {
          if (typeof d?.content !== 'string') continue;
          const mine = docs.find((x) => x.id && x.id === d.id) || docs.find((x) => !x.id && x.title === d.title);
          if (mine) { mine.content = d.content; continue; }
          const type = String(d.textdoc_type || 'document');
          docs.push({ title: d.title, content: d.content, kind: type === 'document' ? 'markdown' : 'code', lang: type.split('/')[1] || '', from: -1, at: turn() });
        }
      } catch { /* the replayed versions will do */ }
      // Images: fetched here (they need your sign-in) and passed on as data, within a few seconds.
      const fetchImg = async (ptr) => {
        // sediment://file_…, in a shared chat sediment://file_…?shared_conversation_id=…
        const [id, q = ''] = String(ptr).replace(/^[\w-]+:\/\//, '').split('?');
        const qs = new URLSearchParams(q);
        if (shared) qs.set('shared_conversation_id', qs.get('shared_conversation_id') || gpt[2]);
        else qs.set('conversation_id', conv);
        qs.set('inline', 'false');
        const urls = [`/backend-api/files/download/${id}?${qs}`, `/backend-api/files/${id}/download${shared ? `?shared_conversation_id=${encodeURIComponent(qs.get('shared_conversation_id'))}` : ''}`];
        if (!/^sediment:/.test(ptr)) urls.reverse();
        for (const u of urls) {
          try {
            const meta = await (await api(u)).json();
            if (!meta?.download_url) continue;
            const href = new URL(meta.download_url, location.href).href;
            try {
              const b = await (await fetch(href, { credentials: new URL(href).origin === location.origin ? 'include' : 'omit' })).blob();
              if (b.type.startsWith('image/') && b.size < 8e6) return await blobData(b);
            } catch { /* cross-origin without CORS: the signed link itself still works for a while */ }
            return href;
          } catch { /* next */ }
        }
        return null;
      };
      await findPictures(looks, api);
      for (const l of looks) l.list[l.at] = uiToMd(l.raw, { imgs: l.imgs, found: l.found, gen: l.gen() });
      for (const t of turns) t.answers = t.answers.filter(Boolean);
      const got = await Promise.all(pending.slice(0, 24).map(([, , p]) => Promise.race([fetchImg(p), new Promise((res) => setTimeout(() => res(null), 5000))])));
      pending.slice(0, 24).forEach(([t, where, p], i) => {
        const src = got[i];
        if (where === 'images') { if (src) turns[t].images.push(src); }
        else turns[t].answers.push(src ? '![Image](' + src + ')' : '*An image ChatGPT made (couldn’t be fetched).*');
      });
      placeArtifacts(turns, docs, 'Canvas');
      gptDbg = { api: turns.length, canvas: docs.length, images: got.filter(Boolean).length + '/' + pending.length, ...(shared ? { shared: true } : {}) };
      if (turns.length) {
        const content = chatDoc('ChatGPT', j.title || 'ChatGPT conversation', turns);
        return { kind: 'markdown', chat: 'ChatGPT', title: j.title || title(), url: location.href, content, text: content.length, dbg: gptDbg };
      }
    } catch (e) { gptDbg = { api: String(e?.message || e).slice(0, 60) }; }
  }
  const cld = location.hostname === 'claude.ai' && location.pathname.match(/\/chat\/([0-9a-f-]{36})/);
  if (cld) {
    try {
      let org = (document.cookie.match(/(?:^|;\s*)lastActiveOrg=([0-9a-f-]{36})/) || [])[1];
      if (!org) {
        const orgs = await (await fetch('/api/organizations', { credentials: 'include' })).json();
        org = (orgs.find((o) => (o.capabilities || []).includes('chat')) || orgs[0])?.uuid;
      }
      if (!org) throw new Error('no org');
      const r = await fetch(`/api/organizations/${org}/chat_conversations/${cld[1]}?tree=True&rendering_mode=messages&render_all_tools=true`, { credentials: 'include' });
      if (!r.ok) throw new Error('api ' + r.status);
      const j = await r.json();
      const all = j.chat_messages || [];
      // The branch on screen: walk back from the current leaf (edits and retries fork).
      const byId = new Map(all.map((m) => [m.uuid, m]));
      let chain = [];
      for (let m = byId.get(j.current_leaf_message_uuid); m; m = byId.get(m.parent_message_uuid)) chain.unshift(m);
      if (!chain.length) chain = [...all].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      // With web search, one paragraph arrives as several text pieces, each with the
      // sources it cites: put them back together, the sources as links after each.
      const textOf = (m) => {
        if (!Array.isArray(m.content) || !m.content.length) return (m.text || '').trim();
        let out = '', joined = false;
        for (const c of m.content) {
          if (c?.type !== 'text' || !c.text) { if (c?.type) joined = false; continue; }
          const src = (c.citations || []).map((x) => ({ url: x?.url || x?.details?.url || x?.source?.url || x?.metadata?.url, source: x?.details?.source || x?.source?.name }));
          const links = cite(src);
          out += (out && !joined ? '\n\n' : '') + c.text.replace(/\s*$/, (ws) => links + ws);
          joined = true;
        }
        return out.replace(/<\/?(?:antml:)?cite\b[^>]*>/g, '').trim();
      };
      // Artifacts: the artifacts tool (create / update / rewrite), and files Claude made
      // for you to download (create_file / str_replace under outputs/).
      const KINDS = { 'text/markdown': 'markdown', 'text/html': 'html', 'image/svg+xml': 'svg', 'application/vnd.ant.mermaid': 'mermaid', 'application/vnd.ant.react': 'code' };
      const LANG = { py: 'python', js: 'javascript', ts: 'typescript', jsx: 'jsx', tsx: 'tsx', sh: 'bash', rb: 'ruby', rs: 'rust', yml: 'yaml', md: '', txt: '' };
      const byExt = (p) => { const e = (p.match(/\.(\w+)$/) || [])[1]?.toLowerCase() || '';
        return { kind: /^(md|markdown)$/.test(e) ? 'markdown' : /^html?$/.test(e) ? 'html' : e === 'svg' ? 'svg' : /^(mmd|mermaid)$/.test(e) ? 'mermaid' : 'code', lang: LANG[e] ?? e }; };
      const arts = new Map();
      const turns = [];
      for (const m of chain) {
        const t = textOf(m);
        if (m.sender === 'human') { turns.push({ prompt: t, answers: [] }); continue; }
        if (m.sender !== 'assistant') continue;
        if (!turns.length) turns.push({ prompt: '', answers: [] });
        const at = turns.length - 1;
        if (t) turns[at].answers.push(t);
        for (const c of Array.isArray(m.content) ? m.content : []) {
          if (c?.type !== 'tool_use' || !c.input) continue;
          const x = c.input;
          if (c.name === 'artifacts' && x.id) {
            let a = arts.get(x.id);
            if (!a) { a = { title: x.title, content: '', from: at }; arts.set(x.id, a); }
            if (x.title) a.title = x.title;
            if (x.type) Object.assign(a, { kind: KINDS[x.type] || 'code', lang: x.type === 'application/vnd.ant.react' ? 'jsx' : x.language || '' });
            if (x.command === 'update' && typeof x.old_str === 'string') a.content = a.content.replace(x.old_str, () => x.new_str || '');
            else if (typeof x.content === 'string') a.content = x.content;
            a.at = at;
          } else if (/^(create_file|str_replace|str_replace_based_edit_tool)$/.test(c.name) && /\/outputs\//.test(x.path || '')) {
            let a = arts.get(x.path);
            if (!a) { a = { title: x.path.split('/').pop(), content: '', from: at, ...byExt(x.path) }; arts.set(x.path, a); }
            if (typeof x.file_text === 'string') a.content = x.file_text;
            else if (typeof x.old_str === 'string') a.content = a.content.replace(x.old_str, () => x.new_str || '');
            a.at = at;
          }
        }
      }
      placeArtifacts(turns, [...arts.values()], 'Artifact');
      gptDbg = { api: turns.length, artifacts: arts.size };
      if (turns.some((t) => t.answers.length || t.extras?.length)) {
        const name = j.name || title().replace(/\s*[-|·]\s*Claude$/i, '');
        const content = chatDoc('Claude', name || 'Claude conversation', turns);
        return { kind: 'markdown', chat: 'Claude', title: name || title(), url: location.href, content, text: content.length, dbg: gptDbg };
      }
    } catch (e) { gptDbg = { api: String(e?.message || e).slice(0, 60) }; }
  }

  // 1b. AI chats (ChatGPT, Claude, Gemini): the whole conversation, each prompt a heading
  // (like Claude Code sessions), not the one reply Readability would pick.
  // ChatGPT: data-message-author-role, or since its late-2026 redesign the prompt's
  // bubble and the answer's text (data-user-message-bubble / data-markdown-text-style).
  const GPT_DOM = {
    msg: '[data-message-author-role], [data-user-message-bubble], [data-markdown-text-style="assistant-message"]',
    role: (n) => n.getAttribute('data-message-author-role') || (n.matches('[data-user-message-bubble]') ? 'user' : 'assistant'),
    body: (n) => n.querySelector('.markdown') || n,
    name: 'ChatGPT',
  };
  const CHATS = {
    'chatgpt.com': GPT_DOM,
    'chat.openai.com': GPT_DOM,
    'claude.ai': { msg: '[data-testid="user-message"], [data-is-streaming], .font-claude-response, .font-claude-message', role: (n) => (n.matches('[data-testid="user-message"]') ? 'user' : 'assistant'), body: (n) => n, name: 'Claude' },
    // The ChatGPT / Codex desktop app (app://): its own markup, not chatgpt.com's.
    'app://-': { msg: '[data-content-search-unit-key$=":user"], [data-markdown-text-style="assistant-message"]', role: (n) => (n.matches('[data-content-search-unit-key]') ? 'user' : 'assistant'), body: (n) => n, name: 'ChatGPT' },
    'gemini.google.com': { msg: 'user-query, model-response', role: (n) => (n.localName === 'user-query' ? 'user' : 'assistant'), body: (n) => n.querySelector('.query-text, message-content') || n, name: 'Gemini' },
  };
  const chat = CHATS[location.protocol === 'app:' ? 'app://-' : location.hostname];
  // Gemini keeps only the latest turns on the page and loads older ones as you scroll
  // up: scroll its history to the top until no more arrive, then put it back.
  if (location.hostname === 'gemini.google.com' && document.querySelector('user-query')) {
    let sc = document.querySelector('user-query').parentElement;
    while (sc && !(sc.scrollHeight > sc.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
    if (sc) {
      const fromBottom = sc.scrollHeight - sc.scrollTop;
      const until = Date.now() + 6000;
      for (let n = -1, same = 0; same < 3 && Date.now() < until;) {
        const count = document.querySelectorAll('user-query').length;
        same = count === n ? same + 1 : 0;
        n = count;
        sc.scrollTop = 0;
        await new Promise((r) => setTimeout(r, 350));
      }
      sc.scrollTop = sc.scrollHeight - fromBottom;
    }
  }
  const msgs = chat ? [...document.querySelectorAll(chat.msg)].filter((n, i, all) => !all.some((o) => o !== n && o.contains(n))) : [];
  if (msgs.length) {
    const turns = []; // { prompt, answers: [html] }
    // Gemini: pictures it made sit outside the answer's text, and a canvas appears in the
    // answer only as a chip; its content is in a side panel, there only while it is open.
    const gem = location.hostname === 'gemini.google.com', chips = [];
    const geminiExtras = (n, b) => {
      for (const img of n.querySelectorAll('img')) {
        if (chat.body(n).contains(img) || img.closest('model-thoughts, sources-carousel-inline, source-inline-chip, sources-list, [class*="avatar"]')) continue;
        if ((img.naturalWidth || img.width) >= 160) b.append(img.cloneNode(true));
      }
      for (const chip of b.querySelectorAll('immersive-entry-chip, .immersive-entry-chip, [data-test-id*="immersive"]')) {
        if (!b.contains(chip)) continue;
        const t = (chip.querySelector('[data-test-id="artifact-text"], [class*="title"]')?.textContent || chip.textContent || '').trim().split('\n')[0].trim().slice(0, 120);
        const p = document.createElement('p'), em = document.createElement('em');
        em.textContent = `Canvas: ${t || 'untitled'}`;
        p.append(em);
        chip.replaceWith(p);
        chips.push({ title: t, turn: turns.length - 1 });
      }
    };
    for (const n of msgs) {
      const role = chat.role(n);
      const b = chat.body(n).cloneNode(true);
      if (role === 'user') {
        // Whichever keeps the line breaks (innerText depends on the page's CSS).
        const nl = (x) => (x.match(/\n/g) || []).length;
        const it = chat.body(n).innerText || '', tc = b.textContent || '';
        // Gemini starts each prompt with a hidden "You said" for screen readers.
        let prompt = (nl(it) >= nl(tc.trim()) ? it : tc).trim().replace(gem ? /^You said\s*/ : /^$/, '');
        // Gemini also holds each prompt twice (whole, then line by line): keep one copy.
        const flat = (x) => x.replace(/\s+/g, ' ').trim();
        const ps = prompt.split(/\n{2,}/);
        for (let k = 0; k < ps.length - 1; k++) if (flat(ps[k]) === flat(ps.slice(k + 1).join(' '))) { ps.splice(k, 1); k--; }
        for (let k = 1; k < ps.length; k++) if (flat(ps[k]) === flat(ps[k - 1])) ps.splice(k--, 1);
        prompt = ps.join('\n\n');
        turns.push({ prompt, answers: [] });
      } else if (role === 'assistant') {
        if (!turns.length) turns.push({ prompt: '', answers: [] });
        if (gem) geminiExtras(n, b);
        // Citation chips and footnote markers: a small link to the source, or nothing.
        b.querySelectorAll('source-footnote, source-inline-chip, sources-carousel-inline, sources-carousel, [data-testid*="citation"], .citation-pill')
          .forEach((el) => {
            if (!b.contains(el)) return;
            const a = el.querySelector('a[href^="http"]') || el.closest('a[href^="http"]');
            if (!a || el.matches('sources-carousel-inline, sources-carousel')) { el.remove(); return; }
            const sup = document.createElement('sup'), link = document.createElement('a');
            link.href = a.href;
            link.textContent = (a.textContent || '').trim().replace(/\s*\+\d+$/, '').slice(0, 40) || host(a.href);
            sup.append(link);
            el.replaceWith(sup);
          });
        // ChatGPT's code blocks are a <code> that keeps its line breaks through CSS, not a <pre>:
        // without a <pre> the reader would run the lines together. Put them in one, with the
        // language its header names (a diagram's source is recognised by its first word).
        b.querySelectorAll('code').forEach((c) => {
          if (c.closest('pre') || !/\n/.test(c.textContent) || !/whitespace-pre/.test(c.className)) return;
          const text = c.textContent.replace(/\n+$/, '');
          const head = c.closest('[class*="rounded"]')?.querySelector('[class*="sticky"], .truncate, div > span')?.textContent.trim().toLowerCase() || '';
          const lang = /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|journey|mindmap|timeline|gitGraph|quadrantChart)\b/.test(text.trim()) ? 'mermaid'
            : /^[\w+#.-]{1,20}$/.test(head) && !/^(code|plain text|text)$/.test(head) ? head.replace(/^c\+\+$/, 'cpp') : '';
          const pre = document.createElement('pre'), k = document.createElement('code');
          if (lang) k.className = `language-${lang}`;
          k.textContent = text;
          pre.append(k);
          (c.closest('[class*="rounded"]') || c).replaceWith(pre);
        });
        clean(b);
        // Move the children rather than copying innerHTML: Gemini enforces Trusted Types.
        b.querySelectorAll('h1, h2, h3').forEach((h) => { const x = document.createElement(h.localName === 'h3' ? 'h4' : 'h3'); x.append(...h.childNodes); h.replaceWith(x); });
        turns[turns.length - 1].answers.push(b.innerHTML);
      }
    }
    const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    // The open Gemini canvas (or Deep Research report), after the answer that made it.
    const panel = gem && document.querySelector('immersive-panel, code-immersive-panel, deep-research-immersive-panel, [class*="immersive-panel"]');
    if (panel && panel.textContent.trim().length > 40) {
      const ptitle = (panel.querySelector('[data-test-id*="title"], [class*="title"], h1, h2')?.textContent || '').trim().split('\n')[0].trim().slice(0, 120);
      const rich = panel.querySelector('.ProseMirror, [contenteditable="true"], message-content, .markdown');
      const lines = panel.querySelector('.view-lines, .cm-content');
      let html;
      if (rich) {
        const c = clean(rich.cloneNode(true));
        c.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => { const x = document.createElement('h' + Math.min(6, +h.localName[1] + 3)); x.append(...h.childNodes); h.replaceWith(x); });
        html = c.innerHTML;
      }
      else if (lines) {
        const ls = [...lines.querySelectorAll('.view-line, .cm-line')].sort((a, b) => (parseFloat(a.style.top) || 0) - (parseFloat(b.style.top) || 0));
        html = `<pre><code>${esc(ls.map((l) => l.textContent.replace(/\u00a0/g, ' ')).join('\n'))}</code></pre>` +
          '<p><em>Code editors keep only the lines on screen, so this may be part of the code.</em></p>';
      } else html = clean(panel.cloneNode(true)).innerHTML;
      const near = (c) => c.title && ptitle && (c.title.includes(ptitle) || ptitle.includes(c.title));
      const at = (chips.findLast(near) || chips.at(-1))?.turn ?? turns.length - 1;
      turns[Math.max(0, at)]?.answers.push(`<h3>Canvas: ${esc(ptitle || 'open canvas')}</h3>${html}`);
    }
    const out = turns.map((t, i) => {
      const { head: h, rest } = promptParts(t.prompt);
      const head = h || `${chat.name}’s answer`;
      const quote = rest.trim() ? `<blockquote>${rest.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('')}</blockquote>` : '';
      return `${i ? '<hr>' : ''}<h2 id="gr-turn-${i + 1}">${esc(head)}</h2>${quote}${t.answers.join('<hr>')}`;
    }).join('');
    const tt = (location.protocol === 'app:' && document.querySelector('[aria-current="page"]')?.innerText.trim().split('\n')[0]) || document.title.replace(/\s*[-|·]\s*(ChatGPT|Claude|Gemini)$/i, '').trim() || `${chat.name} chat`;
    const text = turns.reduce((n, t) => n + t.prompt.length + t.answers.join('').length, 0);
    return { kind: 'html', chat: chat.name, title: tt, url: location.href, content: out, text, dbg: { ...gptDbg, dom: msgs.length } };
  }

  // 2. GitHub: the Markdown itself where we can get it, else GitHub's rendered posts.
  if (location.hostname === 'github.com') {
    const [owner, repo, kind, ref, ...rest] = location.pathname.split('/').filter(Boolean);
    const reserved = ['settings', 'orgs', 'notifications', 'search', 'marketplace', 'explore', 'topics', 'sponsors', 'login'];
    if (owner && repo && !reserved.includes(owner)) {
      const decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
      const dir = (p) => p.split('/').slice(0, -1).join('/');
      try {
        if (kind === 'blob' && /\.(md|markdown|mdx)$/i.test(rest.join('/'))) {
          const p = rest.join('/');
          const r = await fetch(`/${owner}/${repo}/raw/${ref}/${p}`);
          if (r.ok) return { kind: 'markdown', title: `${repo}: ${p.split('/').pop()}`, url: location.href, content: await r.text(), base: `https://github.com/${owner}/${repo}/raw/${ref}/${dir(p)}` };
        } else if (!kind || kind === 'tree') {
          const sub = kind === 'tree' ? rest.join('/') : '';
          const q = kind === 'tree' ? `?ref=${encodeURIComponent(ref)}` : '';
          const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/readme${sub ? '/' + sub : ''}${q}`, { credentials: 'omit' });
          if (r.ok) {
            const j = await r.json();
            const at = kind === 'tree' ? ref : 'HEAD';
            return { kind: 'markdown', title: `${owner}/${repo}`, url: location.href, content: decode(j.content), base: `https://github.com/${owner}/${repo}/raw/${at}/${dir(j.path)}` };
          }
        }
      } catch { /* private repo or rate-limited: fall through to the page */ }
      const postsHTML = () => {
        const ps = [...document.querySelectorAll('.markdown-body')].filter((n) => !n.parentElement.closest('.markdown-body') && n.textContent.trim());
        if (!ps.length) return '';
        const div = document.createElement('div');
        ps.forEach((n, i) => { if (i) div.appendChild(document.createElement('hr')); div.appendChild(n.cloneNode(true)); });
        return clean(div).innerHTML;
      };
      // Code changes: a PR's "Files changed" / "Changes" tab (all of it, one commit,
      // or a range of commits), a commit, or a comparison. GitHub's own .diff file.
      const sub = rest[0] || '', pick = rest[1] || '';
      let diffUrl = null, scope = '';
      if (kind === 'commit' && /^[0-9a-f]{7,40}$/i.test(ref)) { diffUrl = `/${owner}/${repo}/commit/${ref}.diff`; scope = `Commit ${ref.slice(0, 7)}`; }
      else if (kind === 'compare' && ref) { diffUrl = `/${owner}/${repo}/compare/${[ref, ...rest].join('/')}.diff`; scope = `Comparing ${[ref, ...rest].join('/')}`; }
      else if (kind === 'pull' && /^\d+$/.test(ref) && /^(files|changes|commits?)$/.test(sub)) {
        const range = pick.match(/^([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})$/i);
        if (range) { diffUrl = `/${owner}/${repo}/compare/${range[1]}...${range[2]}.diff`; scope = `Commits ${range[1].slice(0, 7)}…${range[2].slice(0, 7)}`; }
        else if (/^[0-9a-f]{7,40}$/i.test(pick)) { diffUrl = `/${owner}/${repo}/commit/${pick}.diff`; scope = `Commit ${pick.slice(0, 7)}`; }
        else { diffUrl = `/${owner}/${repo}/pull/${ref}.diff`; scope = `Pull request #${ref}`; }
      }
      if (diffUrl) {
        const intro = postsHTML();
        // "Fix the thing by someone · Pull Request #12 · owner/repo" → "Fix the thing (#12)"
        const t = document.title.split(' · ')[0].replace(/\s+by\s+\S+$/, '').trim();
        const label = kind === 'pull' ? `${t} (#${ref})` : t || title();
        return {
          kind: 'diff', title: label, url: location.href, scope, repo: `${owner}/${repo}`, intro,
          diffUrl: abs(diffUrl), fallback: intro ? { kind: 'html', title: title(), url: location.href, content: intro } : null,
        };
      }

      const posts = [...document.querySelectorAll('.markdown-body')].filter((n) => !n.parentElement.closest('.markdown-body') && n.textContent.trim());
      if (posts.length) {
        const div = document.createElement('div');
        posts.forEach((n, i) => { if (i) div.appendChild(document.createElement('hr')); div.appendChild(n.cloneNode(true)); });
        return { kind: 'html', title: title(), url: location.href, content: clean(div).innerHTML };
      }
    }
  }

  // 3. Google Docs: the page is a canvas, so hand back where to export it from.
  if (location.hostname === 'docs.google.com') {
    const m = location.pathname.match(/^\/document\/(?:u\/\d+\/)?d\/([\w-]+)/);
    if (m) {
      const tabId = new URLSearchParams(location.search).get('tab');
      const q = tabId ? `&tab=${encodeURIComponent(tabId)}` : '';
      const base = `https://docs.google.com/document/d/${m[1]}/export`;
      return {
        kind: 'gdoc', title: document.title.replace(/\s+-\s+Google Docs$/, '').trim(), url: location.href,
        sources: [
          { type: 'md', url: `${base}?format=md${q}`, wait: 6000 },
          { type: 'mobile', url: `https://docs.google.com/document/d/${m[1]}/mobilebasic${tabId ? '?tab=' + encodeURIComponent(tabId) : ''}`, wait: 5000 },
          { type: 'html', url: `${base}?format=html${q}`, wait: 5000 },
        ],
      };
    }
  }

  // 4. Articles, newsletters, blogs: Readability (Firefox Reader View's engine).
  try {
    // eslint-disable-next-line no-undef
    const art = new Readability(mathify(document.cloneNode(true)), { keepClasses: false }).parse();
    if (art?.content && (art.textContent || '').trim().length > 200) {
      const div = document.createElement('div');
      div.innerHTML = art.content;
      const text = art.textContent.trim().length;
      return { kind: 'html', title: art.title || title(), byline: art.byline || '', site: art.siteName || '', url: location.href, content: clean(div).innerHTML, text, dbg: chat ? { ...gptDbg, dom: 0 } : undefined };
    }
  } catch { /* fall through */ }

  // 5. Anything else: the main part of the page as it is. Little text here usually
  // means the real content is in an iframe; "weak" asks the caller to look there.
  const main = (document.querySelector('article, main, [role="main"]') || document.body).cloneNode(true);
  main.querySelectorAll('nav, header, footer, aside').forEach((n) => n.remove());
  clean(main);
  const text = main.textContent.replace(/\s+/g, ' ').trim().length;
  return { kind: 'html', title: title(), url: location.href, content: main.innerHTML, text, weak: text < 400, dbg: chat ? { ...gptDbg, dom: 0 } : undefined };
}
