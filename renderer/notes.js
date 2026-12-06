// Notes: a floating panel beside the page. Select text and press S (or the "Add to notes"
// button that appears by the selection) to keep it; write your own notes underneath.
// The panel can be dragged by its header, resized from its edges and corners, and
// collapsed to its header. Everything is kept in localStorage: the notes, and where the
// panel sits.
//
//   initNotes({ store, toast, doc: () => ({ id, title } | null), jump: (block, text) => void,
//               where: 'where notes are kept, shown at the panel's foot' })
//   returns { toggle(), open(), addSelection() }

const NOTES_KEY = 'gr:notes';
const UI_KEY = 'gr:notes-ui';
const MIN_W = 260, MIN_H = 180, HEAD_H = 46, MARGIN = 8;

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function when(t) {
  const d = new Date(t);
  if (isNaN(d)) return '';
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toTimeString().slice(0, 5) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toTimeString().slice(0, 5);
}

// ---------- clean text from a selection in the page ----------
// The page's own markup makes a poor copy: a list marker is its own element (so "•" lands
// on a line by itself), formulas are there twice (KaTeX's drawing and its MathML), and
// zero-width characters ride along. These walk the selection block by block instead and
// give tidy plain text, plus simple HTML for rich editors.

const UNIT = '[data-b], .chunk, .cine-card';
const INVISIBLE = /[\u200b-\u200d\u2060-\u2064\ufeff\u00ad]/g;
const NBSP = /\u00a0/g;
const DROP = 'button, script, style, .mk, [hidden], [aria-hidden="true"]';
const BLOCK_TAG = /^(P|DIV|LI|H[1-6]|BLOCKQUOTE|PRE|TABLE|FIGURE|FIGCAPTION|UL|OL|SECTION)$/;
const elOf = (n) => (n && n.nodeType === 1 ? n : n?.parentElement);

// A formula as one line of text you can read and paste anywhere, written out from its
// MathML so the layout survives: x², x^(n+1), x_i, (a+b)/(2c), √(x+1), ∑_(i=1)ⁿ,
// [1, 0; 0, 1]. Not the TeX source, which reads as noise outside an editor, and not the
// drawing's characters, which lose powers and fractions (x² would come out "x2").
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', '−': '⁻', n: 'ⁿ', i: 'ⁱ', T: 'ᵀ' };
// Accents drawn over a letter, as combining marks: x̄, x̂, x̃, ẋ, v⃗.
const ACCENT = { 'ˉ': '\u0304', '¯': '\u0304', '‾': '\u0305', '^': '\u0302', 'ˆ': '\u0302', '~': '\u0303', '˜': '\u0303', '˙': '\u0307', '¨': '\u0308', '→': '\u20d7', '⃗': '\u20d7' };
const BIG_OP = /^(∑|∏|∐|∫|∬|∭|∮|⋃|⋂|⋁|⋀|⨁|⨂|lim|max|min|sup|inf|limsup|liminf)$/;
const tight = (s) => s.replace(/\s+/g, '');
// Wrapped in brackets unless it is one symbol, a number, a word, or already bracketed.
function group(s, word = true) {
  s = s.trim();
  if (/^(.|\d+(\.\d+)?)$/u.test(s) || (word && /^[A-Za-z]+$/.test(s))) return s;
  if (/^\(.*\)$/.test(s) && !/\)\s*.*\(/.test(s.slice(1, -1))) return s;
  return `(${s})`;
}
const sub = (base, s) => `${base}_${group(tight(s), false)}`;
function sup(base, e) {
  e = tight(e);
  if (e.length <= 3 && [...e].every((c) => SUP[c])) return base + [...e].map((c) => SUP[c]).join('');
  if (/^[′″‴']+$/.test(e)) return base + e; // primes
  return `${base}^${group(e, false)}`;
}
// A big operator with its limits gets a space before what it applies to.
// So does a function name: sin² x, not sin²x.
const spaced = (base, s) => (BIG_OP.test(base.trim()) || /^[A-Za-z]{2,}$/.test(base.trim()) ? s + ' ' : s);
function mathml(n) {
  if (n.nodeType === 3) return n.nodeValue;
  if (n.nodeType !== 1) return '';
  const tag = n.localName, kids = [...n.children];
  const k = (i) => (kids[i] ? mathml(kids[i]) : '');
  switch (tag) {
    case 'annotation': case 'annotation-xml': case 'mphantom': return '';
    case 'semantics': return k(0);
    case 'mi': {
      const t = n.textContent;
      return t.length > 1 && /^[A-Za-z]+$/.test(t) ? t + ' ' : t; // sin x, not sinx
    }
    case 'mn': case 'mtext': case 'ms': return n.textContent;
    case 'mo': {
      const t = n.textContent.replace(INVISIBLE, '').trim(); // function application (sin⁡x) is invisible
      if (BIG_OP.test(t)) return t + ' ';
      return /^[=<>≤≥≠≈≡→←↔⇒⇔∈∉⊂⊆∪∩+−×÷±∓·]$/.test(t) && n.getAttribute('form') !== 'prefix' && n.previousElementSibling ? ` ${t} ` : t; // −x, ±i: no space
    }
    case 'mspace': return ' ';
    case 'msup': return spaced(k(0), sup(k(0).trim(), k(1)));
    case 'msub': return spaced(k(0), sub(k(0).trim(), k(1)));
    case 'msubsup': return spaced(k(0), sup(sub(k(0).trim(), k(1)), k(2)));
    case 'munder': return spaced(k(0), sub(k(0).trim(), k(1)));
    case 'mover': {
      const acc = k(1).trim();
      if (n.getAttribute('accent') === 'true') return k(0) + (ACCENT[acc] || acc);
      return spaced(k(0), sup(k(0).trim(), k(1)));
    }
    case 'munderover': return spaced(k(0), sup(sub(k(0).trim(), k(1)), k(2)));
    case 'mfrac': return /^0(px|em)?$/.test(n.getAttribute('linethickness') || '')
      ? `${tight(k(0))} choose ${tight(k(1))}` : `${group(k(0))}/${group(k(1))}`;
    case 'msqrt': return `√${group(kids.map(mathml).join(''))}`;
    case 'mroot': return `${k(1)}√${group(k(0))}`;
    case 'mtable': {
      const rows = kids.map((r) => [...r.children].map((c) => mathml(c).replace(/\s+/g, ' ').trim()).join(', ')).join('; ');
      // A matrix that already has its brackets drawn around it doesn't get a second pair.
      return n.previousElementSibling?.localName === 'mo' ? rows : `[${rows}]`;
    }
    default: return kids.length ? kids.map(mathml).join('') : n.textContent;
  }
}
function mathText(el) {
  const m = el.querySelector('math');
  // Only part of a formula selected (no MathML in the copy): its drawing's characters, once.
  const s = m ? mathml(m) : (el.querySelector('.katex-html') || el).textContent;
  return s.replace(INVISIBLE, '').replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')')
    .replace(/\b([A-Za-z]{2,}) \(/g, '$1(').trim(); // det(A), sin(x)
}

function textOf(n, pre = false) {
  if (n.nodeType === 3) {
    const v = n.nodeValue.replace(INVISIBLE, '').replace(NBSP, ' ');
    return pre ? v : v.replace(/\s+/g, ' ');
  }
  if (n.nodeType === 11) return [...n.childNodes].map((c) => textOf(c, pre)).join('');
  if (n.nodeType !== 1) return '';
  if (n.matches('.katex-display, .katex')) return mathText(n);
  if (n.matches(DROP)) return '';
  const tag = n.tagName;
  if (tag === 'BR') return '\n';
  if (tag === 'IMG') return n.alt || '';
  if (tag === 'PRE') pre = true;
  if (tag === 'TR') return [...n.children].map((c) => textOf(c, pre).trim()).join('\t') + '\n';
  const s = [...n.childNodes].map((c) => textOf(c, pre)).join('');
  return BLOCK_TAG.test(tag) ? '\n' + s + '\n' : s;
}

// The page element a cloned unit came from (a clone may lack its list marker).
function originalOf(el) {
  if (el.dataset?.b != null) return document.querySelector(`#stage [data-b="${el.dataset.b}"]`);
  if (el.dataset?.c != null) return document.querySelector(`#stage .chunk[data-c="${el.dataset.c}"]`);
  if (el.classList?.contains('cine-card')) return document.querySelector('#stage .cine-card:not(.leave)');
  return null;
}

function describe(el, orig) {
  const o = orig || el;
  const has = (sel) => !!o.querySelector?.(sel);
  const tag = o.tagName || '';
  let kind = 'p', level = 0;
  if (o.classList?.contains('li') || has(':scope > .mk')) kind = 'li';
  else if (/^H[1-6]$/.test(tag)) { kind = 'h'; level = +tag[1]; }
  else if (o.classList?.contains('h')) { kind = 'h'; level = +([...o.classList].find((c) => /^h\d$/.test(c)) || 'h2')[1]; }
  else if (tag === 'PRE' || has(':scope > pre')) kind = 'code';
  else if (o.classList?.contains('tbl') || has(':scope > table')) kind = 'table';
  else if (tag === 'BLOCKQUOTE' || o.classList?.contains('q')) kind = 'quote';
  let text = textOf(el, kind === 'code');
  if (kind === 'code') text = text.replace(/^\n+|\s+$/g, '');
  else {
    text = text.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{2,}/g, '\n').replace(/ {2,}/g, ' ').trim();
    if (kind === 'li' || kind === 'h' || kind === 'p') text = text.replace(/\n+/g, kind === 'p' ? '\n' : ' ');
  }
  const marker = kind === 'li' ? (o.querySelector?.(':scope > .mk')?.textContent.trim() || '•') : '';
  const depth = kind === 'li' ? parseInt(o.style?.getPropertyValue('--depth')) || 0 : 0;
  return { kind, level, text, marker, depth, el };
}

// Inline HTML of a unit, minus markers, buttons, attributes and doubled formulas.
function cleanInline(el) {
  const box = document.createElement('div');
  box.append(...[...(el.nodeType === 11 ? el.cloneNode(true) : el.cloneNode(true)).childNodes]);
  for (const k of box.querySelectorAll('.katex-display, .katex')) if (box.contains(k)) k.replaceWith(mathText(k));
  for (const x of box.querySelectorAll(DROP)) x.remove();
  for (const x of [...box.querySelectorAll('*')]) {
    for (const a of [...x.attributes]) if (!(x.tagName === 'A' && a.name === 'href') && !(x.tagName === 'IMG' && /^(src|alt)$/.test(a.name))) x.removeAttribute(a.name);
    if (/^(DIV|SPAN)$/.test(x.tagName)) x.replaceWith(...x.childNodes);
  }
  const w = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  for (let t; (t = w.nextNode());) t.nodeValue = t.nodeValue.replace(INVISIBLE, '');
  return box.innerHTML.trim();
}

// Inline Markdown of a unit: bold, italics, code and links kept; markers, buttons and
// doubled formulas left out. Nothing is escaped, so it reads cleanly pasted anywhere.
function inlineMd(n) {
  if (n.nodeType === 3) return n.nodeValue.replace(INVISIBLE, '').replace(NBSP, ' ').replace(/\s+/g, ' ');
  if (n.nodeType !== 1 && n.nodeType !== 11) return '';
  if (n.nodeType === 1) {
    if (n.matches('.katex-display, .katex')) return mathText(n);
    if (n.matches(DROP)) return '';
    if (n.tagName === 'BR') return '\n';
    if (n.tagName === 'IMG') return n.alt || '';
  }
  const inner = [...n.childNodes].map(inlineMd).join('');
  if (n.nodeType === 11 || !inner.trim()) return inner;
  const wrap = (m) => {
    const lead = inner.match(/^\s*/)[0], trail = inner.match(/\s*$/)[0];
    return lead + m + inner.trim() + m + trail;
  };
  switch (n.tagName) {
    case 'B': case 'STRONG': return wrap('**');
    case 'I': case 'EM': return wrap('*');
    case 'CODE': return wrap('`');
    case 'A': return /^https?:/.test(n.getAttribute('href') || '') ? `[${inner.trim()}](${n.getAttribute('href')})` : inner;
    default: return BLOCK_TAG.test(n.tagName) ? '\n' + inner + '\n' : inner;
  }
}
const mdLine = (s) => s.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{2,}/g, '\n').replace(/ {2,}/g, ' ').trim();

function unitMd(u) {
  switch (u.kind) {
    case 'li': {
      const mk = /^\d/.test(u.marker) ? u.marker.replace(/[^\d.)]/g, '') || '1.' : '-';
      return '    '.repeat(u.depth) + mk + ' ' + mdLine(inlineMd(u.el)).replace(/\n/g, ' ');
    }
    case 'h': return '#'.repeat(u.level || 2) + ' ' + mdLine(inlineMd(u.el)).replace(/\n/g, ' ');
    case 'code': {
      const f = u.text.includes('```') ? '~~~' : '```';
      return `${f}\n${u.text}\n${f}`;
    }
    case 'table': {
      const rows = [...(u.el.querySelectorAll?.('tr') || [])].map((r) => [...r.children].map((c) => mdLine(inlineMd(c)).replace(/\n/g, ' ').replace(/\|/g, '\\|')));
      if (!rows.length) return u.text;
      const w = Math.max(...rows.map((r) => r.length));
      const line = (r) => '| ' + [...r, ...Array(w - r.length).fill('')].join(' | ') + ' |';
      return [line(rows[0]), '|' + ' --- |'.repeat(w), ...rows.slice(1).map(line)].join('\n');
    }
    case 'quote': return mdLine(inlineMd(u.el)).split('\n').map((l) => '> ' + l).join('\n');
    default: return mdLine(inlineMd(u.el));
  }
}

export function cleanSelection(range) {
  const frag = range.cloneContents();
  let units = [...frag.querySelectorAll(UNIT)].filter((el) => !el.parentElement?.closest(UNIT));
  units = units.length
    ? units.map((el) => describe(el, originalOf(el)))
    : [describe(frag, elOf(range.startContainer)?.closest(UNIT))];
  units = units.filter((u) => u.text.trim());
  let text = '', html = '', md = '', list = null;
  units.forEach((u, i) => {
    const prev = units[i - 1];
    const sep = i ? (prev.kind === 'li' && u.kind === 'li' ? '\n' : '\n\n') : '';
    text += sep;
    md += sep + unitMd(u);
    if (u.kind === 'li') text += '  '.repeat(u.depth) + u.marker + ' ' + u.text;
    else text += u.text;
    const ordered = /^\d/.test(u.marker);
    if (list && (u.kind !== 'li' || list !== (ordered ? 'ol' : 'ul'))) { html += `</${list}>`; list = null; }
    if (u.kind === 'li') {
      if (!list) { list = ordered ? 'ol' : 'ul'; html += `<${list}>`; }
      html += `<li>${cleanInline(u.el)}</li>`;
    } else if (u.kind === 'h') html += `<h${u.level}>${cleanInline(u.el)}</h${u.level}>`;
    else if (u.kind === 'code') html += `<pre><code>${escHtml(u.text)}</code></pre>`;
    else if (u.kind === 'table') html += cleanInline(u.el);
    else if (u.kind === 'quote') html += `<blockquote>${cleanInline(u.el)}</blockquote>`;
    else html += `<p>${cleanInline(u.el)}</p>`;
  });
  if (list) html += `</${list}>`;
  return { text: text.trim(), html, md: md.trim() };
}

// ---------- a clip as Markdown ----------
// A clip keeps its passage as Markdown (lists, code, tables, headings), so it shows and
// exports with its shape. Clips kept before that have only plain text: their shape is
// worked out from it, as well as it can be.

const LIST_LINE = /^([ \t]*)([•◦▪‣*+-]|\d+[.)])[ \t]+(.*)$/;
// Lines that are a drawing or code, not prose: indented, or only rules, pipes and arrows.
const looksCode = (lines) => lines.length > 1 && lines.some((l) => !LIST_LINE.test(l) && (/^ {2,}\S/.test(l) || /^[\s|v^<>+=_*\/\\.:─│┌┐└┘├┤┬┴┼↓↑→←-]+$/.test(l)));
function legacyMd(text) {
  const t = (text || '').replace(/^([ \t]*)([•◦▪‣]|\d+[.)])[ \t]*\n+[ \t]*(?=\S)/gm, '$1$2 '); // "•" alone on a line
  return t.split(/\n[ \t]*\n+/).map((par) => {
    const lines = par.replace(/\s+$/, '').split('\n');
    if (looksCode(lines)) return '```\n' + lines.join('\n') + '\n```';
    const out = [];
    let prevList = null;
    for (const l of lines) {
      const m = l.match(LIST_LINE);
      const isList = !!m;
      if (prevList !== null && isList !== prevList) out.push(''); // a list and its text apart
      out.push(m ? m[1].replace(/\t/g, '    ') + (/^\d/.test(m[2]) ? m[2] : '-') + ' ' + m[3] : l.trim());
      prevList = isList;
    }
    return out.join('\n');
  }).join('\n\n');
}
const clipMd = (n) => n.md || legacyMd(n.text);

// Markdown (the subset clips and notes use) as HTML for the panel.
function inlineHTML(s) {
  return escHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*(\S(?:.*?\S)?)\*(?![*\w])/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<span class="nf-a">$1</span>');
}
function fmt(md) {
  const lines = (md || '').replace(/\r/g, '').trim().split('\n');
  if (!lines[0] && lines.length === 1) return '';
  let out = '', para = [], i = 0;
  const flush = () => { if (para.length) out += `<div class="nf-p">${para.map(inlineHTML).join('<br>')}</div>`; para = []; };
  while (i < lines.length) {
    const l = lines[i];
    let m = l.match(/^\s*(```|~~~)/);
    if (m) {
      flush();
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(m[1]); i++) body.push(lines[i]);
      i++;
      out += `<pre class="nf-code">${escHtml(body.join('\n'))}</pre>`;
      continue;
    }
    i++;
    if (!l.trim()) { flush(); continue; }
    if ((m = l.match(/^#{1,6}\s+(.*)$/))) { flush(); out += `<div class="nf-h">${inlineHTML(m[1])}</div>`; continue; }
    if ((m = l.match(LIST_LINE))) {
      flush();
      const mk = /^\d/.test(m[2]) ? m[2] : '•';
      const d = Math.min(4, Math.ceil(m[1].replace(/\t/g, '    ').length / 4));
      out += `<div class="nf-li" style="--d:${d}"><span class="nf-mk">${escHtml(mk)}</span><span>${inlineHTML(m[3])}</span></div>`;
      continue;
    }
    if ((m = l.match(/^>\s?(.*)$/))) { flush(); out += `<div class="nf-q">${inlineHTML(m[1])}</div>`; continue; }
    if (/^\|.*\|\s*$/.test(l)) {
      flush();
      const rows = [l];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => inlineHTML(c.trim().replace(/\\\|/g, '|')));
      out += '<table class="nf-tbl">' + rows.filter((r) => !/^\|[\s:|-]+\|\s*$/.test(r))
        .map((r, k) => '<tr>' + cells(r).map((c) => (k ? `<td>${c}</td>` : `<th>${c}</th>`)).join('') + '</tr>').join('') + '</table>';
      continue;
    }
    para.push(l);
  }
  flush();
  return out;
}

export function initNotes({ store, toast, doc, jump, where = '' }) {
  let notes = store.get(NOTES_KEY, []);
  if (!Array.isArray(notes)) notes = [];
  const ui = {
    open: false, collapsed: false, scope: 'doc',
    w: 380, h: Math.min(560, innerHeight - 200), x: null, y: 84,
    ...store.get(UI_KEY, {}),
  };
  const saveNotes = () => store.set(NOTES_KEY, notes);
  const saveUi = () => store.set(UI_KEY, ui);

  // ---------- markup ----------

  const panel = document.createElement('aside');
  panel.id = 'notes';
  panel.setAttribute('aria-label', 'Notes');
  panel.innerHTML = `
    <header class="notes-head" title="Drag to move · double-click to collapse">
      <span class="notes-title">Notes <span class="notes-count"></span></span>
      <div class="notes-scope" role="tablist">
        <button data-scope="doc" title="Notes from this document">This doc</button>
        <button data-scope="all" title="Notes from every document">All</button>
      </div>
      <span class="notes-tools">
        <button data-n="clear" title="Delete all these notes" aria-label="Delete all these notes">
          <svg viewBox="0 0 24 24" width="15" height="15"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button data-n="copy" title="Copy these notes as Markdown" aria-label="Copy as Markdown">
          <svg viewBox="0 0 24 24" width="15" height="15"><rect x="8" y="8" width="12" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>
        </button>
        <button data-n="collapse" title="Collapse / expand" aria-label="Collapse">
          <svg viewBox="0 0 24 24" width="15" height="15"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button data-n="close" title="Close (M)" aria-label="Close notes">
          <svg viewBox="0 0 24 24" width="15" height="15"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </span>
    </header>
    <div class="notes-body">
      <div class="notes-list"></div>
      <div class="notes-compose">
        <textarea rows="1" placeholder="Write a note…"></textarea>
        <div class="notes-keys"><kbd>Enter</kbd> adds it · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line</div>
      </div>
      <div class="notes-confirm" hidden>
        <span></span>
        <button data-n="clear-yes" class="danger">Delete</button>
        <button data-n="clear-no">Cancel</button>
      </div>
    </div>
    <i class="notes-grip" data-dir="l"></i><i class="notes-grip" data-dir="r"></i><i class="notes-grip" data-dir="b"></i>
    <i class="notes-grip" data-dir="lb"></i><i class="notes-grip" data-dir="rb"></i>`;
  document.body.append(panel);

  const clipBtn = document.createElement('button');
  clipBtn.id = 'clip-btn';
  clipBtn.type = 'button';
  clipBtn.hidden = true;
  clipBtn.innerHTML = '<span>+</span> Add to notes <kbd>S</kbd>';
  document.body.append(clipBtn);

  const list = panel.querySelector('.notes-list');
  const compose = panel.querySelector('.notes-compose textarea');
  const head = panel.querySelector('.notes-head');
  const collapseBtn = panel.querySelector('[data-n="collapse"]');
  const confirmBar = panel.querySelector('.notes-confirm');
  // Where the notes are kept: in the title's tooltip, out of the way.
  if (where) panel.querySelector('.notes-title').title = `Saved in ${where}`;

  // ---------- geometry ----------

  // Collapsed, the panel tucks into the bottom-right corner as a small tab; expanding
  // puts it back where it was, at the size it was.
  function place() {
    panel.classList.toggle('collapsed', ui.collapsed);
    panel.hidden = !ui.open;
    head.title = ui.collapsed ? 'Open the notes' : 'Drag to move · double-click to tuck it into the corner';
    collapseBtn.title = ui.collapsed ? 'Open the notes' : 'Tuck into the corner';
    if (ui.collapsed) {
      Object.assign(panel.style, { left: '', top: '', width: '', height: '' });
      return;
    }
    const w = clamp(ui.w, MIN_W, innerWidth - 2 * MARGIN);
    const h = clamp(ui.h, MIN_H, innerHeight - 2 * MARGIN);
    if (ui.x == null) ui.x = innerWidth - w - 24;
    const x = clamp(ui.x, MARGIN, innerWidth - w - MARGIN);
    const y = clamp(ui.y, MARGIN, innerHeight - h - MARGIN);
    Object.assign(panel.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
  }
  addEventListener('resize', place);

  // Drag by the header (not its buttons).
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button') || ui.collapsed) return;
    e.preventDefault();
    const r = panel.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    panel.classList.add('moving');
    const move = (ev) => { ui.x = ev.clientX - dx; ui.y = ev.clientY - dy; place(); };
    const up = () => {
      head.removeEventListener('pointermove', move);
      panel.classList.remove('moving');
      const p = panel.getBoundingClientRect();
      ui.x = p.left; ui.y = p.top;
      saveUi();
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up, { once: true });
    head.addEventListener('pointercancel', up, { once: true });
  });
  head.addEventListener('dblclick', (e) => { if (!e.target.closest('button') && !ui.collapsed) setCollapsed(true); });
  // The tucked-away tab opens with one click anywhere on it.
  head.addEventListener('click', (e) => { if (ui.collapsed && !e.target.closest('button')) setCollapsed(false); });

  // Belt and braces for touch: while dragging or resizing, the finger never scrolls.
  panel.addEventListener('touchmove', (e) => { if (panel.classList.contains('moving')) e.preventDefault(); }, { passive: false });

  // Resize from the edges and bottom corners.
  for (const g of panel.querySelectorAll('.notes-grip')) {
    g.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = g.dataset.dir;
      const r = panel.getBoundingClientRect();
      const sx = e.clientX, sy = e.clientY;
      g.setPointerCapture(e.pointerId);
      panel.classList.add('moving');
      const move = (ev) => {
        const ddx = ev.clientX - sx, ddy = ev.clientY - sy;
        if (dir.includes('r')) ui.w = clamp(r.width + ddx, MIN_W, innerWidth - r.left - MARGIN);
        if (dir.includes('l')) {
          const w = clamp(r.width - ddx, MIN_W, r.right - MARGIN);
          ui.x = r.right - w; ui.w = w;
        }
        if (dir.includes('b') && !ui.collapsed) ui.h = clamp(r.height + ddy, MIN_H, innerHeight - r.top - MARGIN);
        place();
      };
      const up = () => { g.removeEventListener('pointermove', move); panel.classList.remove('moving'); saveUi(); measure(); };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up, { once: true });
      g.addEventListener('pointercancel', up, { once: true });
    });
  }

  // ---------- showing notes ----------

  const current = () => doc();
  function visibleNotes() {
    const d = current();
    if (ui.scope === 'all' || !d) return notes;
    return notes.filter((n) => n.doc === d.id);
  }

  // Grows a field to its text. Only while it is on screen: measured hidden (the panel
  // tucked away, a card folded) it would come out a sliver too thin to click into.
  function autosize(t) {
    if (!t.offsetParent) return;
    t.style.height = 'auto';
    t.style.height = t.scrollHeight + 2 + 'px';
  }

  // Cards are folded by default: the passage in a few lines, your thought under it.
  // One card at a time opens, to read whole and to write in; a click anywhere outside it
  // folds it again.
  let activeId = null;
  const cardOf = (id) => list.querySelector(`.note[data-id="${CSS.escape(id)}"]`);
  const noteOf = (id) => notes.find((x) => x.id === id);

  function cardHTML(n, d, showSource) {
    const own = n.kind !== 'clip';
    const here = d && n.doc === d.id;
    const body = (own ? n.text : n.comment) || '';
    const src = showSource && n.title ? `<span class="note-src" title="${escHtml(n.title)}">${escHtml(n.title)}</span>` : '';
    return `<article class="note ${own ? 'own' : 'clip'}${n.id === activeId ? ' active' : ''}" data-id="${escHtml(n.id)}">
      ${own ? '' : `<div class="note-quote">${fmt(clipMd(n))}</div>`}
      <div class="note-view${body.trim() ? '' : ' empty'}">${fmt(body)}</div>
      <textarea class="note-text" rows="1" placeholder="${own ? 'Write a note…' : 'Add your thoughts…'}">${escHtml(body)}</textarea>
      <footer class="note-meta">${src}<span class="note-time">${when(n.at)}</span>
        ${!own && !body.trim() ? '<span class="note-hint">+ Add a thought</span>' : ''}
        <span class="note-actions">${!own && here ? '<button data-n="go" title="Show this passage in the page">Go to passage</button>' : ''}<button data-n="del" class="del" title="Delete this note">Delete</button></span>
      </footer>
    </article>`;
  }

  // A folded card shows a fade where its text goes on.
  function measure(root = list) {
    for (const el of root.querySelectorAll('.note:not(.active) .note-quote, .note:not(.active) .note-view')) {
      el.classList.remove('clamped');
      el.classList.toggle('clamped', el.scrollHeight > el.clientHeight + 2);
    }
  }

  function render() {
    const d = current();
    for (const b of panel.querySelectorAll('[data-scope]')) b.classList.toggle('on', b.dataset.scope === (d ? ui.scope : 'all'));
    panel.querySelector('[data-scope="doc"]').disabled = !d;
    const shown = visibleNotes();
    panel.querySelector('.notes-count').textContent = shown.length ? shown.length : '';
    if (!shown.some((n) => n.id === activeId)) activeId = null;
    if (!shown.length) {
      list.innerHTML = `<p class="notes-empty">${d && ui.scope === 'doc'
        ? 'Nothing here yet.<br>Select text in the page and press <kbd>S</kbd> to keep it, or write a note below.'
        : 'No notes yet.'}</p>`;
      return;
    }
    const showSource = ui.scope === 'all' || !d;
    list.innerHTML = shown.map((n) => cardHTML(n, d, showSource)).join('');
    measure();
    const a = activeId && cardOf(activeId);
    if (a) autosize(a.querySelector('.note-text'));
  }

  function activate(id, { focus = true } = {}) {
    if (activeId === id) return;
    deactivate();
    const card = cardOf(id);
    if (!card) return;
    activeId = id;
    card.classList.add('active');
    for (const el of card.querySelectorAll('.clamped')) el.classList.remove('clamped');
    const t = card.querySelector('.note-text');
    autosize(t);
    if (focus) {
      t.focus({ preventScroll: true });
      t.setSelectionRange(t.value.length, t.value.length);
    }
    card.scrollIntoView({ block: 'nearest' });
  }

  function deactivate() {
    if (!activeId) return;
    const id = activeId;
    activeId = null;
    const card = cardOf(id), n = noteOf(id);
    if (!card) return;
    if (card.contains(document.activeElement)) document.activeElement.blur();
    // A note of your own left empty goes.
    if (n && n.kind !== 'clip' && !n.text.trim()) {
      notes = notes.filter((x) => x !== n);
      saveNotes();
      card.remove();
      const c = visibleNotes().length;
      panel.querySelector('.notes-count').textContent = c || '';
      if (!c) render();
      return;
    }
    clearTimeout(list.saveT);
    saveNotes();
    if (n) card.outerHTML = cardHTML(n, current(), ui.scope === 'all' || !current());
    measure();
  }

  // Done writing: a click anywhere outside the open card, in the panel or in the page,
  // folds it, and you are back to reading.
  document.addEventListener('pointerdown', (e) => {
    if (activeId && !e.target.closest?.('.note.active')) deactivate();
  }, true);

  list.addEventListener('input', (e) => {
    const t = e.target.closest('.note-text');
    if (!t) return;
    const n = noteOf(t.closest('.note').dataset.id);
    if (!n) return;
    if (n.kind === 'clip') n.comment = t.value; else n.text = t.value;
    n.edited = Date.now();
    autosize(t);
    clearTimeout(list.saveT);
    list.saveT = setTimeout(saveNotes, 300);
  });
  list.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.target.closest('.note-text')) { e.preventDefault(); e.stopPropagation(); deactivate(); }
  });
  list.addEventListener('click', (e) => {
    const card = e.target.closest('.note');
    if (!card) return;
    const id = card.dataset.id;
    const b = e.target.closest('[data-n]');
    if (b?.dataset.n === 'del') {
      if (activeId === id) activeId = null;
      notes = notes.filter((x) => x.id !== id);
      saveNotes();
      return render();
    }
    if (b?.dataset.n === 'go') {
      const n = noteOf(id);
      if (n) jump(n.block, n.text);
      return;
    }
    // Selecting text in a card to copy it doesn't open it.
    if (String(getSelection() || '').trim() && !e.target.closest('textarea')) return;
    if (!card.classList.contains('active')) return activate(id);
    // In the open card, a click anywhere but the passage puts you in the field.
    if (!e.target.closest('.note-quote, textarea, button')) card.querySelector('.note-text').focus();
  });

  compose.addEventListener('input', () => autosize(compose));
  compose.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); compose.blur(); return; }
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    const text = compose.value.trim();
    if (!text) return;
    const d = current();
    notes.push({ id: newId(), kind: 'note', text, doc: d?.id || '', title: d?.title || '', at: Date.now() });
    saveNotes();
    compose.value = '';
    autosize(compose);
    if (ui.scope === 'doc' && !d) ui.scope = 'all';
    render();
    list.scrollTop = list.scrollHeight;
  });

  // ---------- header buttons ----------

  function setCollapsed(c) {
    if (c) deactivate();
    ui.collapsed = c;
    saveUi();
    place();
    if (!c) measure();
  }
  panel.addEventListener('click', (e) => {
    const s = e.target.closest('[data-scope]');
    if (s && !s.disabled) { ui.scope = s.dataset.scope; saveUi(); return render(); }
    const b = e.target.closest('.notes-tools [data-n]');
    if (!b) return;
    if (b.dataset.n === 'close') return close();
    if (b.dataset.n === 'collapse') return setCollapsed(!ui.collapsed);
    if (b.dataset.n === 'copy') return copyMarkdown();
    if (b.dataset.n === 'clear') return askClear();
  });

  // Delete all: the notes in view (this document's, or every one with All), after a
  // second click in the bar that asks. The desktop app keeps a backup of them anyway.
  function askClear() {
    const n = visibleNotes().length;
    if (!n) return toast('No notes to delete');
    if (ui.collapsed) setCollapsed(false);
    const d = current();
    confirmBar.querySelector('span').textContent = ui.scope === 'all' || !d
      ? `Delete all ${n} note${n === 1 ? '' : 's'}, from every document?`
      : `Delete this document's ${n} note${n === 1 ? '' : 's'}?`;
    confirmBar.hidden = false;
    confirmBar.querySelector('[data-n="clear-no"]').focus();
  }
  confirmBar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-n]');
    if (!b) return;
    confirmBar.hidden = true;
    if (b.dataset.n !== 'clear-yes') return;
    const gone = new Set(visibleNotes().map((x) => x.id));
    notes = notes.filter((x) => !gone.has(x.id));
    saveNotes();
    render();
    toast(`Deleted ${gone.size} note${gone.size === 1 ? '' : 's'}${/notes.json$/.test(where) ? ' · a backup is in the backups folder next to notes.json' : ''}`);
  });
  confirmBar.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); confirmBar.hidden = true; } });

  function markdown() {
    const shown = visibleNotes();
    const d = current();
    const out = [`# Notes${ui.scope === 'doc' && d ? `: ${d.title}` : ''}`];
    let lastTitle = null;
    for (const n of shown) {
      if (ui.scope === 'all' && n.title !== lastTitle) { out.push(`## ${n.title || 'Untitled'}`); lastTitle = n.title; }
      if (n.kind === 'clip') {
        // The passage as a quote: every line of it, blank ones too, so lists, code and
        // tables stay inside the quote and keep their shape.
        out.push(clipMd(n).split('\n').map((l) => (l.trim() ? '> ' + l : '>')).join('\n'));
        if (n.comment?.trim()) out.push(n.comment.trim());
      } else out.push(n.text.trim());
    }
    return out.join('\n\n') + '\n';
  }
  async function copyMarkdown() {
    if (!visibleNotes().length) return toast('No notes to copy');
    const text = markdown();
    try { await navigator.clipboard.writeText(text); }
    catch {
      const t = document.createElement('textarea');
      t.value = text;
      document.body.append(t);
      t.select();
      document.execCommand('copy');
      t.remove();
    }
    toast('Notes copied as Markdown');
  }

  // ---------- open / close ----------

  function open() {
    ui.open = true;
    saveUi();
    place();
    render();
  }
  function close() {
    deactivate();
    ui.open = false;
    saveUi();
    place();
  }
  const toggle = () => (ui.open ? close() : open());

  // ---------- selection → notes ----------

  // The selected text in the page, with the block it starts in; null if nothing (or
  // something outside the page, like the notes themselves) is selected.
  function pageSelection() {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const node = elOf(range.startContainer);
    if (!node?.closest('#stage')) return null;
    const { text, html, md } = cleanSelection(range);
    if (!text) return null;
    const blockEl = node.closest('[data-b]') || range.cloneContents().querySelector?.('[data-b]');
    const block = blockEl ? Number(blockEl.dataset.b) : null;
    return { text, html, md, block, range };
  }

  function addSelection() {
    const s = pageSelection();
    if (!s) { toast('Select some text first'); return false; }
    const d = current();
    const id = newId();
    notes.push({ id, kind: 'clip', text: s.text, md: s.md, comment: '', block: s.block, doc: d?.id || '', title: d?.title || '', at: Date.now() });
    saveNotes();
    getSelection().removeAllRanges();
    clipBtn.hidden = true;
    if (ui.scope === 'doc' && !d) ui.scope = 'all';
    deactivate();
    if (!ui.open) open(); else render();
    if (ui.collapsed) setCollapsed(false);
    list.scrollTop = list.scrollHeight;
    // The new clip opens, its thoughts field ready, without taking the keyboard from the page.
    activate(id, { focus: false });
    const words = s.text.split(/\s+/).length;
    toast(`Added to notes · ${words} word${words === 1 ? '' : 's'}`);
    return true;
  }

  // The "Add to notes" button follows the selection.
  let selT = 0;
  function updateClipBtn() {
    const s = pageSelection();
    if (!s) { clipBtn.hidden = true; return; }
    const rects = s.range.getClientRects();
    const r = rects[rects.length - 1] || s.range.getBoundingClientRect();
    clipBtn.hidden = false;
    const bw = clipBtn.offsetWidth, bh = clipBtn.offsetHeight;
    let x = clamp(r.right - bw / 2, MARGIN, innerWidth - bw - MARGIN);
    let y = r.bottom + 10;
    if (y + bh > innerHeight - MARGIN) y = Math.max(MARGIN, r.top - bh - 10);
    clipBtn.style.left = x + 'px';
    clipBtn.style.top = y + 'px';
  }
  document.addEventListener('selectionchange', () => {
    clearTimeout(selT);
    selT = setTimeout(updateClipBtn, 180);
  });
  // Scrolling moves the text away from the button; hide it until the selection changes again.
  document.addEventListener('scroll', () => { clipBtn.hidden = true; }, true);
  clipBtn.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the selection
  clipBtn.addEventListener('click', (e) => { e.stopPropagation(); addSelection(); });

  // Copying from the page gives the same clean text a clip keeps (and simple HTML for
  // editors that take it), not the page's markup: no lone "•" lines, no doubled formulas.
  document.addEventListener('copy', (e) => {
    const s = pageSelection();
    if (!s || !e.clipboardData) return;
    e.clipboardData.setData('text/plain', s.text);
    if (s.html) e.clipboardData.setData('text/html', s.html);
    e.preventDefault();
  });

  place();
  if (ui.open) render();

  return {
    toggle,
    open,
    addSelection,
    hasSelection: () => !!pageSelection(),
    refresh: () => { if (ui.open) render(); }, // a new document was opened
    // Notes or the panel changed elsewhere (another tab, with the browser extension).
    reload() {
      const n = store.get(NOTES_KEY, []);
      notes = Array.isArray(n) ? n : [];
      Object.assign(ui, store.get(UI_KEY, {}));
      place();
      if (ui.open && !panel.contains(document.activeElement)) render();
    },
  };
}
