// Glass Reader — renderer.
// One document model, five ways to read it. Position is tracked as a block
// index so switching layouts (or settings) never loses your place.

import { parseDocument, esc } from './parsers.js';
import { initNotes } from './notes.js';
import { initHistory } from './history.js';
import { initThemeMenu } from './theme-menu.js';
import { platformOf, bindings, renderHelp } from './keys.js';

const $ = (s) => document.querySelector(s);
const api = window.reader || null;
const PLATFORM = platformOf(api);
const body = document.body;
const stage = $('#stage');

const FONTS = {
  serif: ['"Literata", Georgia, serif', 'Serif'],
  sans: ['"Inter Variable", Inter, system-ui, sans-serif', 'Sans'],
  mono: ['"JetBrains Mono", ui-monospace, monospace', 'Mono'],
};
const THEMES = {
  glass: 'Glass', studio: 'Studio', frost: 'Frost', clear: 'Clear',
  daylight: 'Daylight', paper: 'Paper', lamp: 'Lamp', dusk: 'Dusk', night: 'Night', lightsout: 'Lights out',
  ocean: 'Ocean', forest: 'Forest', plum: 'Plum', sand: 'Sand', mint: 'Mint', sky: 'Sky', rose: 'Rose',
};
// The room each one is made for, shown when you switch (see the notes in styles.css).
const THEME_ROOM = {
  daylight: 'bright room or sunlight', paper: 'well-lit room', lamp: 'evening, lamp-lit room',
  dusk: 'dim room', night: 'dark room', lightsout: 'dark room, before sleep · dim the screen too',
};
// What the others are, for the background picker.
const THEME_ABOUT = {
  glass: api?.inPage ? 'the page behind, blurred' : 'your desktop behind, blurred',
  clear: 'see-through, darkened', frost: 'see-through, light',
  studio: 'a spotlit dark stage; text fades at the edges',
  ocean: 'deep navy, aqua accents', forest: 'deep green, sage accents', plum: 'aubergine, rose accents',
  sand: 'warm sand, teal accents', mint: 'pale mint, green ink', sky: 'pale sky blue, deep blue ink', rose: 'blush page, burgundy accents',
};
const FULL = 1000; // measure value meaning "use the full screen width"
const MAX_MEASURE = 240; // widest set width; zoomed-out text fits a lot per line
const DEFAULTS = { mode: 'column', font: 'sans', size: 20, measure: 76, leadAdj: 0, theme: 'studio', align: 'left', para: 'space', wpm: 240, hud: false };

// Settings and notes are yours everywhere, not per page: where the reader runs inside web
// pages (the browser extension), each site has its own localStorage, so these keys are
// also handed to api.persist, which keeps one copy for every site and tab. The desktop
// apps have one origin, so localStorage alone already is that copy.
const SHARED = /^gr:(settings|notes|notes-ui|history)$/;
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ }
    if (SHARED.test(k)) try { api?.persist?.(k, v); } catch { /* not available */ }
  },
};
const S = { ...DEFAULTS, ...store.get('gr:settings', {}) };
// "Full" used to be stored as 160 (the old widest set width was 120).
if (S.measure === 160 && !S.measure2) S.measure = FULL;
S.measure2 = true;
const saveSettings = () => store.set('gr:settings', S);

// back / fwd: the documents before and after this one (⌫ and ⇧⌫, like a browser's).
const st = { doc: null, file: null, back: [], fwd: [], histId: null, inbox: false, key: null, pos: 0, html: '', chunks: [], chunk: 0, cum: [], total: 1, heads: [], playing: false };
let mode = null;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- typography: line height follows size and width ----------

// Characters per line as shown: the set width, or what fits on screen if that's less.
function charsPerLine() {
  const fits = Math.round((innerWidth - 96) / (S.size * 0.5));
  return S.measure < FULL ? Math.min(S.measure, fits) : fits;
}
function autoLead() {
  const cpl = Math.min(charsPerLine(), 140);
  let lh = 1.5 + (cpl - 65) * 0.0045 - (S.size - 20) * 0.007;
  if (S.font === 'sans') lh += 0.04;
  if (S.font === 'mono') lh += 0.06;
  return clamp(lh + S.leadAdj, 1.15, 2.1);
}
const chCache = {};
function chPx() {
  const k = S.font + S.size;
  if (chCache[k]) return chCache[k];
  const probe = document.createElement('span');
  probe.className = 'doc';
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap';
  probe.textContent = '0'.repeat(50);
  document.body.append(probe);
  const w = probe.getBoundingClientRect().width / 50;
  probe.remove();
  return (chCache[k] = w || S.size * 0.55);
}

function applyVars() {
  const r = document.documentElement.style;
  r.setProperty('--font', FONTS[S.font][0]);
  r.setProperty('--size', S.size + 'px');
  r.setProperty('--m', S.measure >= FULL ? 999 : S.measure);
  r.setProperty('--lead', autoLead().toFixed(2));
  r.setProperty('--align', S.align === 'justify' ? 'justify' : 'left');
  body.dataset.theme = S.theme;
  body.classList.toggle('dark', isDark());
  body.classList.toggle('light', !isDark());
  body.classList.toggle('indent', S.para === 'indent');
  applyHud();
  updateHud();
}

// ---------- blocks & chunks ----------

// Diffs: tint added and removed lines, dim the @@ hunk markers.
function codeHTML(b) {
  if (b.lang !== 'diff') return esc(b.text);
  return b.text.split('\n').map((l) => {
    const c = l.startsWith('+') ? 'd-add' : l.startsWith('-') ? 'd-del' : l.startsWith('@@') ? 'd-hunk' : '';
    return c ? `<span class="${c}">${esc(l)}</span>` : esc(l);
  }).join('\n');
}

function blockHTML(b, i) {
  const cls = b.chapterStart && i > 0 ? ['chapter'] : [];
  if (b.anchor?.startsWith('gr-turn')) cls.push('turn'); // a prompt in a Claude conversation
  if (b.anchor?.startsWith('gr-turn') && b.anchor.endsWith('-auto')) cls.push('auto'); // …or an update nobody prompted
  if (b.hasPrompt) cls.push('has-prompt'); // …whose full text follows as a quote (see tidyTurns)
  if (b.labelOnly) cls.push('label-only'); // …which holds its first line too
  if (b.pq) cls.push('pq', 'pq-' + b.pq);
  if (b.meta) cls.push('meta');
  if (b.change) cls.push('chg-' + b.change); // removed / added, in a rendered diff
  const attrs = (extra = []) => {
    const c = [...extra, ...cls];
    return `data-b="${i}"${c.length ? ` class="${c.join(' ')}"` : ''}`;
  };
  switch (b.type) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      // "2. The Magic Number" / "Step 3:" — the number gets its own colour.
      if (b.labelOnly) return `<${b.type} ${attrs()}><span class="th">${b.html}</span></${b.type}>`;
      const html = b.anchor ? b.html : b.html.replace(/^((?:\d+(?:\.\d+)*|[IVX]+|[A-Z])[.):]|(?:Step|Part|Module|Chapter|Phase|Week|Day) \d+[.:]?)\s+(?=\S)/, '<span class="hn">$1</span> ');
      return `<${b.type} ${attrs()}>${html}</${b.type}>`;
    }
    case 'quote': return `<blockquote ${attrs()}>${b.html}</blockquote>`;
    case 'li': return `<div ${attrs(['li'])} style="--depth:${b.depth || 0}"><span class="mk">${esc(b.marker || '•')}</span><div>${b.html}</div></div>`;
    case 'code': return `<pre ${attrs()}><code>${codeHTML(b)}</code></pre>`;
    case 'table': return `<div ${attrs(['tbl'])}>${b.html}</div>`;
    case 'ui': return `<div ${attrs(['ui'])}>${b.html}</div>`;
    case 'img': return `<figure ${attrs()}>${imgHTML(b)}${caption(b)}</figure>`;
    case 'diagram': return `<figure ${attrs(['diagram'])}>${diagramHTML(b)}</figure>`;
    case 'math': return `<div ${attrs(['math'])}>${b.html}</div>`;
    case 'hr': return `<hr ${attrs()}>`;
    default: return `<p ${attrs()}>${b.html}</p>`;
  }
}

function imgHTML(b) {
  const style = b.width ? ` style="width:${b.width}px"` : '';
  return `<img tabindex="0" aria-haspopup="dialog"${b.ink ? ' class="ink"' : ''} src="${esc(b.src)}" alt="${esc(b.alt || '')}"${style}>`;
}
function caption(b) {
  const a = b.alt || '';
  const text = a.length > 3 && !/\.(png|jpe?g|gif|svg|webp)$/i.test(a) ? esc(a) : '';
  // A picture from a web page (ChatGPT's picture searches): where it's from, as a link.
  let site = '';
  try { site = b.href ? new URL(b.href).hostname.replace(/^www\./, '') : ''; } catch { /* not an address */ }
  const link = site ? `<a href="${esc(b.href)}">${esc(site)}</a>` : '';
  return text || link ? `<figcaption>${[text, link].filter(Boolean).join(' · ')}</figcaption>` : '';
}
function diagramHTML(b) {
  if (b.svg) return b.svg.replace('<svg', '<svg tabindex="0" aria-haspopup="dialog"');
  return `<pre><code>${esc(b.text)}</code></pre>${b.error ? `<figcaption>Diagram could not be drawn: ${esc(b.error)}</figcaption>` : ''}`;
}

// ---------- Mermaid diagrams (drawn in the reader's own colours) ----------

const DARK_THEMES = new Set(['glass', 'studio', 'clear', 'night', 'dusk', 'lightsout', 'ocean', 'forest', 'plum']);
const isDark = () => DARK_THEMES.has(S.theme);
let mermaidP = null;
async function renderDiagrams(doc) {
  const list = doc.blocks.filter((b) => b.type === 'diagram');
  const tone = isDark() ? 'dark' : 'light';
  if (!list.length || doc.diagramTone === tone) return false;
  mermaidP ??= import('../node_modules/mermaid/dist/mermaid.esm.min.mjs').then((m) => m.default);
  const mermaid = await mermaidP;
  const dark = tone === 'dark';
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'base',
    fontFamily: '"Inter Variable", Inter, system-ui, sans-serif',
    themeVariables: dark ? {
      darkMode: true, background: 'transparent', fontSize: '15px',
      primaryColor: '#2c2e35', primaryTextColor: '#ececf0', primaryBorderColor: '#70768a',
      secondaryColor: '#33363f', tertiaryColor: '#25272d', lineColor: '#9aa1b2', textColor: '#e2e3e8',
      noteBkgColor: '#3a3628', noteTextColor: '#ece6d2', noteBorderColor: '#7d7354',
      actorBkg: '#2c2e35', actorBorder: '#70768a', actorTextColor: '#ececf0', signalColor: '#c9ccd6', signalTextColor: '#e2e3e8',
      clusterBkg: 'rgba(255,255,255,0.04)', clusterBorder: '#5b6070', edgeLabelBackground: '#24262c',
    } : {
      background: 'transparent', fontSize: '15px',
      primaryColor: '#f3f3f6', primaryTextColor: '#1b1c20', primaryBorderColor: '#8a8f9c',
      secondaryColor: '#ebecf0', tertiaryColor: '#fafafb', lineColor: '#5d6270', textColor: '#1b1c20',
      clusterBkg: 'rgba(0,0,0,0.03)', clusterBorder: '#a3a7b2', edgeLabelBackground: '#ffffff',
    },
  });
  let n = 0;
  for (const b of list) {
    try {
      const { svg } = await mermaid.render(`gr-mmd-${Date.now()}-${n++}`, b.text);
      b.svg = svg;
      b.error = null;
    } catch (err) {
      b.svg = null;
      b.error = String(err?.message || err).split('\n')[0].slice(0, 160);
    }
  }
  doc.diagramTone = tone;
  return true;
}

// Chat prompts: the quoted full prompt under each "You" heading becomes part of one
// prompt card: everything from that one quote (lists, code, tables, pictures). Copies
// that only repeat the prompt are dropped (Gemini's page holds each prompt twice: once
// whole, once line by line), and the "21:07 · 1,571 words" line under it is marked as
// metadata.
function tidyTurns(doc) {
  const flat = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const out = [];
  const bs = doc.blocks;
  for (let i = 0; i < bs.length; i++) {
    const b = bs[i];
    out.push(b);
    if (!b.anchor?.startsWith('gr-turn')) continue;
    let j = i + 1;
    const qs = [];
    const g = bs[j]?.quote;
    while (g && bs[j]?.quote === g) qs.push(bs[j++]);
    // Drop a paragraph that is just the paragraphs after it run together, and repeats.
    for (let k = 0; k < qs.length; k++) {
      const rest = flat(qs.slice(k + 1).map((q) => q.text).join(' '));
      if (rest && flat(qs[k].text) === rest) { qs.splice(k, 1); k--; }
    }
    for (let k = 1; k < qs.length; k++) if (qs[k].type === 'quote' && flat(qs[k].text) === flat(qs[k - 1].text)) qs.splice(k--, 1);
    // The heading is the prompt's first line; the card shows it once, then the rest. When
    // the quote holds the first line too (a long one, cut short in the heading with "…",
    // or one with formatting), the quote is the prompt and the heading only labels it.
    const lead = (s) => flat(s).replace(/^([-•◦▪☐☑]|\d+[.)])\s+/, '');
    const head = flat(b.text).replace(/\s*…$/, '');
    if (qs[0]?.type === 'quote' && qs[0].html?.startsWith(b.html) && flat(qs[0].text).length > flat(b.text).length) {
      qs[0].html = qs[0].html.slice(b.html.length).replace(/^(\s|<br>)+/, '');
      qs[0].text = qs[0].text.trim().slice(b.text.trim().length).trim();
    } else if (head && qs[0] && lead(qs[0].text).startsWith(head)) b.labelOnly = true;
    const all = flat(qs.map((q) => q.text).join(' '));
    const keep = all && all !== flat(b.text) ? qs : [];
    keep.forEach((q, k) => { q.pq = k === keep.length - 1 ? 'end' : 'mid'; out.push(q); });
    if (keep.length) b.hasPrompt = true; else b.labelOnly = false;
    i = j - 1;
    const m = bs[j];
    if (m?.type === 'p' && /^<em>[^<]*<\/em>$/.test(m.html || '') && /(\bwords|\d:\d\d)$/.test(flat(m.text))) m.meta = true;
  }
  doc.blocks = out;
}

function buildDoc() {
  st.html = docHTML(st.doc.blocks);
  st.chunks = makeChunks(st.doc.blocks);
  drawRail();
}

// ---------- prompt rail ----------
// A short line per stop down the right edge (the current one in the accent colour):
// in a chat (ChatGPT, Claude, Gemini, Claude Code, Codex) each of your prompts, in any
// other document its sections. Hovering one shows how it starts; clicking goes there.
const rail = $('#turns');
function railStops(bs) {
  const turns = bs.flatMap((b, i) => (b.anchor?.startsWith('gr-turn') ? [i] : []));
  if (turns.length) return { chat: true, list: turns };
  // Sections: the top two heading levels the document uses (just the top one when that
  // makes too many lines), not counting a lone title at the very start.
  let hs = bs.flatMap((b, i) => (/^h[1-3]$/.test(b.type) ? [i] : []));
  if (hs.length && bs[hs[0]].type === 'h1' && hs.filter((i) => bs[i].type === 'h1').length === 1) hs = hs.slice(1);
  const levels = [...new Set(hs.map((i) => +bs[i].type[1]))].sort();
  let list = hs.filter((i) => levels.slice(0, 2).includes(+bs[i].type[1]));
  if (list.length > 60) list = hs.filter((i) => +bs[i].type[1] === levels[0]);
  return { chat: false, list: list.length > 60 ? [] : list };
}
function drawRail() {
  const bs = st.doc?.blocks || [];
  const { chat, list } = railStops(bs);
  st.turns = list;
  st.railChat = chat;
  rail.hidden = st.turns.length < 2;
  if (rail.hidden) return void rail.replaceChildren();
  const gap = Math.max(2, Math.min(9, Math.floor(innerHeight * 0.6 / st.turns.length) - 8));
  rail.setAttribute('aria-label', st.railChat ? 'Your prompts' : 'Sections');
  rail.innerHTML = `<div class="ticks" style="--g:${gap}px">${st.turns.map((_, k) =>
    `<button type="button" class="tick" data-turn="${k}" aria-label="Prompt ${k + 1}"><i></i></button>`).join('')}</div>`
    + '<div class="tip" aria-hidden="true"><span class="tip-n"></span><div class="tip-h"></div><div class="tip-t"></div></div>';
  markRail();
}
// The start of a prompt: its heading, then its card's text (or the card alone when the
// heading only labels it).
function turnHint(i) {
  const bs = st.doc.blocks;
  if (!st.railChat) { // a section: its heading, then how it begins
    let t = '';
    for (let j = i + 1; j < bs.length && !/^h[1-3]$/.test(bs[j].type) && t.length < 300; j++) t += (t ? ' ' : '') + (bs[j].text || '');
    return { head: bs[i].text, text: t.slice(0, 300) };
  }
  let t = bs[i].labelOnly ? '' : bs[i].text;
  for (let j = i + 1; bs[j]?.pq && t.length < 420; j++) t += (t ? ' ' : '') + bs[j].text;
  return { head: '', text: (t.trim() || bs[i].text).slice(0, 420) };
}
function markRail() {
  if (rail.hidden || !st.turns?.length) return;
  let on = -1;
  st.turns.forEach((i, k) => { if (i <= st.pos) on = k; });
  for (const b of rail.querySelectorAll('.tick')) b.classList.toggle('on', +b.dataset.turn === on);
}
rail.addEventListener('mouseover', (e) => {
  const t = e.target.closest('.tick'), tip = rail.querySelector('.tip');
  if (!t || !tip) return;
  const k = +t.dataset.turn;
  const h = turnHint(st.turns[k]);
  tip.querySelector('.tip-n').textContent = `${st.railChat ? 'You' : 'Section'} · ${k + 1} of ${st.turns.length}`;
  tip.querySelector('.tip-h').textContent = h.head;
  tip.querySelector('.tip-t').textContent = h.text;
  tip.style.top = `${t.offsetTop + t.offsetHeight / 2}px`;
  tip.classList.add('show');
});
rail.addEventListener('mouseleave', () => rail.querySelector('.tip')?.classList.remove('show'));
rail.addEventListener('click', (e) => {
  const t = e.target.closest('.tick');
  if (!t || !st.doc) return;
  const i = st.turns[+t.dataset.turn];
  setPos(i);
  mode?.goTo(i);
});

// The document's HTML: blocks in order, with two kinds framed together. A prompt's text
// (after its "You" heading) is one card, folded to a few lines with a fade when it's long
// (Show more / Show less); a chat's "Writing" block is one section.
const PROMPT_FOLD = 640; // characters: longer prompts start folded
function docHTML(bs) {
  const out = [];
  for (let i = 0; i < bs.length; i++) {
    const b = bs[i];
    out.push(blockHTML(b, i));
    if (b.hasPrompt) {
      const body = [];
      let j = i + 1, len = 0;
      for (; bs[j]?.pq; j++) { body.push(blockHTML(bs[j], j)); len += (bs[j].text || '').length; if (bs[j].pq === 'end') { j++; break; } }
      const long = len > PROMPT_FOLD || body.length > 9;
      const fold = long ? `<div class="pq-fold"><button type="button" class="pq-more" data-pc="${i}">${b.open ? 'Show less' : 'Show more'}</button></div>` : '';
      out.push(`<div class="pq-card${long ? ' long' : ''}${b.open ? ' open' : ''}" data-pc="${i}"><div class="pq-body">${body.join('')}</div>${fold}</div>`);
      i = j - 1;
    } else if (b.writing && bs[i - 1]?.writing !== b.writing) {
      out.pop();
      const body = [];
      let j = i;
      for (; bs[j]?.writing === b.writing; j++) body.push(blockHTML(bs[j], j));
      out.push(`<section class="wb-card"><div class="wb-label">Writing</div>${body.join('')}</section>`);
      i = j - 1;
    }
  }
  return out.join('');
}

// Show more / Show less on a long prompt.
function togglePrompt(btn) {
  const i = +btn.dataset.pc, b = st.doc?.blocks[i];
  const card = btn.closest('.pq-card');
  if (!b || !card) return;
  b.open = !b.open;
  card.classList.toggle('open', b.open);
  btn.textContent = b.open ? 'Show less' : 'Show more';
  st.html = docHTML(st.doc.blocks); // the next mode switch draws it the same way
  // Folding a prompt you've scrolled into: back to its top, not somewhere in the answer.
  if (!b.open) { const r = card.getBoundingClientRect(); if (r.top < 0) card.previousElementSibling?.scrollIntoView({ block: 'start' }); }
  if (mode === Book) mode.relayout();
}

const ABBR = /\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|cf|Fig|No|Vol|pp|approx|Inc|Ltd|Co)\.$/i;
function sentences(text) {
  const parts = text.match(/[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)\s*/g) || [text];
  const out = [];
  for (const p of parts) {
    const prev = out.length ? out[out.length - 1].trim() : '';
    if (prev && (ABBR.test(prev) || /\b[A-Z]\.$/.test(prev) || (/\d\.$/.test(prev) && /^\d/.test(p)))) out[out.length - 1] += p;
    else out.push(p);
  }
  return out.map((s) => s.trim()).filter(Boolean);
}
const MAXC = 210;
function pieces(text) {
  const out = [];
  for (const s of sentences(text)) {
    if (s.length <= MAXC * 1.6) { out.push(s); continue; }
    let cur = '';
    for (const part of s.split(/(?<=[,;:—])\s+/)) {
      if (cur && cur.length + part.length > MAXC) { out.push(cur); cur = part; } else cur = cur ? cur + ' ' + part : part;
    }
    if (cur) out.push(cur);
  }
  return out;
}
function makeChunks(blocks) {
  const out = [];
  blocks.forEach((b, i) => {
    if (b.type === 'hr') return;
    if (b.type === 'code') return out.push({ block: i, kind: 'code', html: `<pre><code>${codeHTML(b)}</code></pre>`, text: b.text, ps: true });
    if (b.type === 'table') return out.push({ block: i, kind: 'table', html: b.html, text: b.text, ps: true });
    if (b.type === 'ui') return out.push({ block: i, kind: 'ui', html: b.html, text: b.text, ps: true });
    if (b.type === 'img') return out.push({ block: i, kind: 'img', html: imgHTML(b) + caption(b), text: b.alt || '', ps: true });
    if (b.type === 'diagram') return out.push({ block: i, kind: 'diagram', html: diagramHTML(b), text: '', ps: true });
    if (b.type === 'math') return out.push({ block: i, kind: 'math', html: b.html, text: b.text, ps: true });
    if (/^h\d$/.test(b.type)) return out.push({ block: i, kind: 'h', level: +b.type[1], html: b.html, text: b.text, ps: true });
    const kind = b.type === 'li' ? 'li' : b.type === 'quote' ? 'q' : 'p';
    const mk = kind === 'li' ? `<span class="mk">${esc(b.marker || '•')}</span>` : '';
    if (b.text.length <= MAXC * 1.25) return out.push({ block: i, kind, html: mk + b.html, text: b.text, ps: true });
    let first = true;
    for (const part of splitHTML(b.html)) { out.push({ block: i, kind, html: (first ? mk : '') + part.html, text: part.text, ps: first }); first = false; }
  });
  return out;
}
// A long paragraph's HTML in reading-sized parts, cut between sentences, keeping its
// formatting: bold, links and formulas stay whole (a formula is never cut in two).
function splitHTML(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const atoms = []; // { html, text, cut: may end a part here }
  for (const n of tpl.content.childNodes) {
    if (n.nodeType === 3) {
      const v = n.nodeValue, ps = pieces(v);
      if (!ps.length) { if (v) atoms.push({ html: ' ', text: ' ', cut: false }); continue; }
      ps.forEach((p, k) => {
        const last = k === ps.length - 1;
        const lead = k === 0 && /^\s/.test(v) ? ' ' : '', trail = !last || /\s$/.test(v) ? ' ' : '';
        atoms.push({ html: lead + esc(p) + trail, text: lead + p + trail, cut: !last || /[.!?…;:]["'”’)\]]*\s*$/.test(v) });
      });
    } else if (n.nodeType === 1) atoms.push({ html: n.outerHTML, text: n.textContent, cut: false });
  }
  // Runs that can't be cut inside (up to the next sentence or clause end), then packed.
  const runs = [];
  let run = null;
  for (const a of atoms) {
    run = run ? { html: run.html + a.html, text: run.text + a.text } : { html: a.html, text: a.text };
    if (a.cut) { runs.push(run); run = null; }
  }
  if (run) runs.push(run);
  const parts = [];
  let cur = null;
  for (const r of runs) {
    const len = cur ? cur.text.trim().length : 0;
    if (cur && len > 50 && len + r.text.length > MAXC) { parts.push(cur); cur = null; }
    cur = cur ? { html: cur.html + r.html, text: cur.text + r.text } : { ...r };
  }
  if (cur) parts.push(cur);
  return parts.map((p) => ({ html: p.html.trim(), text: p.text.replace(/\s+/g, ' ').trim() })).filter((p) => p.text);
}
function chunkForBlock(p) {
  const c = st.chunks;
  let lo = 0, hi = c.length - 1, ans = c.length - 1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (c[m].block >= p) { ans = m; hi = m - 1; } else lo = m + 1; }
  return Math.max(0, ans);
}

// ---------- position, progress ----------

let saveT = 0;
function setPos(p) {
  if (!st.doc) return;
  st.pos = clamp(p | 0, 0, st.doc.blocks.length - 1);
  updateProgress();
  clearTimeout(saveT);
  saveT = setTimeout(savePos, 400);
}
function savePos() {
  if (!st.key) return;
  store.set('gr:pos:' + st.key, st.pos);
  if (st.histId) hist.progress(st.histId, Math.round(st.cum[st.pos] / st.total * 100));
}
function fmtMins(m) {
  if (m < 1) return '<1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
function updateProgress() {
  if (!st.doc) return;
  const f = st.cum[st.pos] / st.total;
  $('#progress i').style.width = (f * 100).toFixed(2) + '%';
  const mins = Math.round((st.total - st.cum[st.pos]) / 5.7 / 230);
  $('#v-stat').textContent = `${Math.round(f * 100)}% · ${fmtMins(mins)} left`;
  let h = -1;
  for (const i of st.heads) { if (i <= st.pos) h = i; else break; }
  $('#section').textContent = h >= 0 ? st.doc.blocks[h].text : st.doc.title;
  markRail();
}

const blockEl = (p) => stage.querySelector(`[data-b="${p}"]`);
let syncRaf = 0, lockUntil = 0;
function probeBlock(y) {
  const x = innerWidth / 2;
  for (let k = 0; k < 10; k++) {
    const el = document.elementFromPoint(x, y + k * 14)?.closest('[data-b]');
    if (el) return +el.dataset.b;
  }
  return null;
}
function scrollSync(m) {
  if (performance.now() < lockUntil || syncRaf) return;
  syncRaf = requestAnimationFrame(() => {
    syncRaf = 0;
    const p = probeBlock(m.readY());
    if (p != null && p !== st.pos) setPos(p);
  });
}
function scrollKeys(sc, e) {
  const line = S.size * autoLead();
  const page = innerHeight * 0.82;
  const by = (top) => sc.scrollBy({ top, behavior: 'smooth' });
  switch (e.key) {
    case 'ArrowDown': case 'j': by(line * 3); return true;
    case 'ArrowUp': case 'k': by(-line * 3); return true;
    case ' ': by(e.shiftKey ? -page : page); return true;
    case 'PageDown': by(page); return true;
    case 'PageUp': by(-page); return true;
    case 'Home': sc.scrollTo({ top: 0, behavior: 'smooth' }); return true;
    case 'End': sc.scrollTo({ top: sc.scrollHeight, behavior: 'smooth' }); return true;
  }
  return false;
}

// ---------- karaoke & word reveal ----------

function wrapWords(el) {
  if (!el.dataset.wrapped) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      if (n.parentElement.closest('pre, table, .mk, .gr-math, math')) continue;
      const parts = n.nodeValue.split(/(\s+)/);
      const frag = document.createDocumentFragment();
      for (const p of parts) {
        if (!p) continue;
        if (/^\s+$/.test(p)) frag.append(p);
        else { const s = document.createElement('span'); s.className = 'w'; s.textContent = p; frag.append(s); }
      }
      n.replaceWith(frag);
    }
    el.dataset.wrapped = '1';
  }
  return [...el.querySelectorAll('.w')];
}
function startKaraoke(el, ms) {
  const words = wrapWords(el);
  const total = words.reduce((a, w) => a + w.textContent.length + 1, 0) || 1;
  let t = 0;
  for (const w of words) { w.style.animationDelay = Math.round(t / total * ms * 0.94) + 'ms'; t += w.textContent.length + 1; }
  el.classList.remove('reveal', 'karaoke');
  void el.offsetWidth;
  el.classList.add('karaoke');
}
const wrappable = (c) => !['code', 'table', 'img', 'diagram', 'math', 'ui'].includes(c.kind);

// ---------- auto-play (Focus & Cinema step chunks; Prompter scrolls) ----------

let playRaf = 0, playLast = 0, playElapsed = 0, playDur = 0, karaokeChunk = -1;
function chunkMs(c) {
  const words = Math.max(1, (c.text || '').split(/\s+/).length);
  let ms = words / S.wpm * 60000;
  if (c.kind === 'h') ms += 500;
  if (!wrappable(c)) ms = Math.max(ms, 4500);
  return Math.max(900, ms) + (c.ps ? 380 : 140);
}
function armChunk() { playElapsed = 0; playDur = chunkMs(st.chunks[st.chunk]); karaokeChunk = st.chunk; }
function playTick(t) {
  if (!st.playing) return;
  playElapsed += Math.min(200, t - playLast);
  playLast = t;
  if (playElapsed >= playDur) {
    if (st.chunk >= st.chunks.length - 1) return pause();
    stepChunk(1);
  }
  playRaf = requestAnimationFrame(playTick);
}
function play() {
  if (!mode?.canPlay || st.playing) return;
  st.playing = true;
  body.classList.remove('paused');
  if (mode === Prompter) Prompter.play();
  else {
    if (karaokeChunk !== st.chunk || playElapsed === 0) { armChunk(); mode.karaoke(); }
    playLast = performance.now();
    playRaf = requestAnimationFrame(playTick);
  }
  updateHud();
}
function pause() {
  if (!st.playing) return;
  st.playing = false;
  cancelAnimationFrame(playRaf);
  body.classList.add('paused');
  Prompter.pause();
  updateHud();
}
const togglePlay = () => (st.playing ? pause() : play());

function stepChunk(d) {
  const n = clamp(st.chunk + d, 0, st.chunks.length - 1);
  if (n === st.chunk) return;
  st.chunk = n;
  if (st.playing) armChunk(); else { karaokeChunk = -1; playElapsed = 0; }
  mode.render(d);
  setPos(st.chunks[n].block);
}
function jumpChunk(n) { stepChunk(n - st.chunk); }

// ---------- modes ----------

const Column = {
  readY: () => innerHeight * 0.16,
  mount() {
    stage.innerHTML = `<div class="scroller"><article class="doc">${st.html}</article></div>`;
    this.sc = stage.firstChild;
    this.sc.addEventListener('scroll', () => scrollSync(this), { passive: true });
  },
  goTo(p) {
    const el = blockEl(p);
    lockUntil = performance.now() + 160;
    if (el) this.sc.scrollTop = el.offsetTop - this.readY() + 4;
  },
  relayout() { this.goTo(st.pos); },
  key(e) { return scrollKeys(this.sc, e); },
};

const Prompter = {
  canPlay: true,
  readY: () => innerHeight * 0.4,
  mount() {
    stage.innerHTML = `<div class="guide"></div><div class="scroller"><article class="doc">${st.html}</article></div>`;
    this.sc = stage.querySelector('.scroller');
    this.y = 0;
    this.sc.addEventListener('scroll', () => {
      if (Math.abs(this.sc.scrollTop - this.y) > 3) this.y = this.sc.scrollTop; // manual scroll while playing
      scrollSync(this);
    }, { passive: true });
  },
  goTo(p) {
    const el = blockEl(p);
    lockUntil = performance.now() + 160;
    if (el) this.sc.scrollTop = this.y = el.offsetTop - this.readY() + 2;
  },
  relayout() { this.goTo(st.pos); },
  speed() {
    const wordsPerLine = Math.min(charsPerLine(), 120) / 5.8;
    const linePx = S.size * 1.45 * autoLead();
    return (S.wpm / 60) / wordsPerLine * linePx;
  },
  play() {
    let last = performance.now();
    this.y = this.sc.scrollTop;
    const tick = (t) => {
      if (!st.playing || mode !== Prompter) return;
      this.y += this.speed() * Math.min(0.1, (t - last) / 1000);
      last = t;
      this.sc.scrollTop = this.y;
      if (this.sc.scrollTop + this.sc.clientHeight >= this.sc.scrollHeight - 2) return pause();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  },
  pause() { cancelAnimationFrame(this.raf); },
  key(e) {
    if (e.key === ' ') { togglePlay(); return true; }
    if (st.playing && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { changeWpm(e.key === 'ArrowUp' ? 10 : -10); return true; }
    return scrollKeys(this.sc, e);
  },
};

const Book = {
  mount() {
    stage.innerHTML = `<div class="book-view"><div class="book-pages"><article class="doc">${st.html}</article><div class="book-gutter"></div></div></div><div class="folio"></div>`;
    this.pagesEl = stage.querySelector('.book-pages');
    this.art = stage.querySelector('.doc');
    this.gutter = stage.querySelector('.book-gutter');
    this.folio = stage.querySelector('.folio');
    this.page = 0;
    this.layout();
  },
  layout() {
    const gap = Math.round(Math.max(56, S.size * 3.2));
    const avail = innerWidth - 120;
    // Prefer a two-page spread: narrow each page down to the space available,
    // as long as a page still holds ~42 characters per line.
    const half = Math.floor((avail - gap) / 2);
    const want = S.measure >= FULL ? half : S.measure * chPx();
    const cols = half >= 42 * chPx() ? 2 : 1;
    const colW = Math.round(Math.min(want, cols === 2 ? half : avail));
    const w = cols * colW + (cols - 1) * gap;
    const h = Math.floor(innerHeight * 0.8);
    Object.assign(this.pagesEl.style, { width: w + 'px', height: h + 'px' });
    Object.assign(this.art.style, { width: w + 'px', height: h + 'px', columnCount: cols, columnWidth: 'auto', columnGap: gap + 'px' });
    this.gutter.style.display = cols === 2 ? '' : 'none';
    this.gutter.style.left = colW + gap / 2 + 'px';
    this.step = w + gap;
    this.cols = cols;
    const last = this.art.lastElementChild;
    const base = this.art.getBoundingClientRect().left;
    const rects = last ? last.getClientRects() : [];
    const lastLeft = rects.length ? rects[rects.length - 1].left - base : 0;
    this.pages = Math.max(1, Math.floor((lastLeft + 2) / this.step) + 1);
  },
  show(anim = true) {
    this.page = clamp(this.page, 0, this.pages - 1);
    const a = this.art;
    if (!anim) a.style.transition = 'none';
    a.style.transform = `translateX(${-this.page * this.step}px)`;
    if (!anim) { void a.offsetWidth; a.style.transition = ''; }
    const p = this.page;
    this.folio.textContent = this.cols === 2
      ? `${p * 2 + 1}–${p * 2 + 2}  /  ${this.pages * 2}`
      : `${p + 1}  /  ${this.pages}`;
  },
  readPos() {
    const kids = this.art.children;
    const base = this.art.getBoundingClientRect().left;
    const target = this.page * this.step + 2;
    let lo = 0, hi = kids.length - 1, ans = 0;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (kids[m].getBoundingClientRect().left - base <= target) { ans = m; lo = m + 1; } else hi = m - 1;
    }
    return +kids[ans].dataset.b;
  },
  goTo(p) {
    const el = blockEl(p);
    if (!el) return;
    const off = el.getBoundingClientRect().left - this.art.getBoundingClientRect().left;
    this.page = Math.floor((off + 2) / this.step);
    this.show(false);
  },
  turn(d) {
    const n = clamp(this.page + d, 0, this.pages - 1);
    if (n === this.page) return;
    this.page = n;
    this.show();
    setPos(this.readPos());
  },
  relayout() { this.layout(); this.goTo(st.pos); },
  wheel(d) { this.turn(d); },
  click(e) {
    if (e.clientX < innerWidth * 0.22) this.turn(-1);
    else if (e.clientX > innerWidth * 0.78) this.turn(1);
  },
  key(e) {
    switch (e.key) {
      case 'ArrowRight': case 'ArrowDown': case 'PageDown': case 'j': this.turn(1); return true;
      case 'ArrowLeft': case 'ArrowUp': case 'PageUp': case 'k': this.turn(-1); return true;
      case ' ': this.turn(e.shiftKey ? -1 : 1); return true;
      case 'Home': this.turn(-this.page); return true;
      case 'End': this.turn(this.pages); return true;
    }
    return false;
  },
};

function chunkKeys(e) {
  switch (e.key) {
    case 'ArrowDown': case 'ArrowRight': case 'PageDown': case 'Enter': case 'j': stepChunk(1); return true;
    case 'ArrowUp': case 'ArrowLeft': case 'PageUp': case 'k': stepChunk(-1); return true;
    case ' ': stepChunk(e.shiftKey ? -1 : 1); return true;
    case 'Home': jumpChunk(0); return true;
    case 'End': jumpChunk(st.chunks.length - 1); return true;
  }
  return false;
}

const Focus = {
  canPlay: true,
  mount() {
    stage.innerHTML = '<div class="focus-view"><div class="focus-track"></div></div>';
    this.track = stage.querySelector('.focus-track');
    this.range = [-1, -1];
    this.last = null;
    this.track.addEventListener('click', (e) => {
      const c = e.target.closest('.chunk');
      if (c && !e.target.closest('a, label, input, img, .pic, svg[aria-haspopup=dialog]') && +c.dataset.c !== st.chunk) jumpChunk(+c.dataset.c);
    });
  },
  chunkDiv(c, i, d) {
    const cls = ['chunk'];
    if (c.kind === 'h') cls.push('h', 'h' + c.level);
    if (c.kind === 'q') cls.push('q');
    if (c.ps && i > 0) cls.push('ps');
    return `<div class="${cls.join(' ')}" data-c="${i}" data-d="${d}">${c.html}</div>`;
  },
  goTo(p) { st.chunk = chunkForBlock(p); this.render(0, true); },
  relayout() { this.render(0, true); },
  render(dir, force = false) {
    const c = st.chunk, N = st.chunks.length;
    let rebuilt = false;
    if (force || c < this.range[0] + 8 || c > this.range[1] - 8) {
      const s = Math.max(0, c - 24), e = Math.min(N, c + 25);
      const ref = this.last ?? c;
      this.range = [s, e - 1];
      this.track.innerHTML = st.chunks.slice(s, e).map((ch, j) => this.chunkDiv(ch, s + j, Math.min(4, Math.abs(s + j - ref)))).join('');
      rebuilt = true;
    }
    const center = (x) => innerHeight * 0.44 - (x.offsetTop + x.offsetHeight / 2);
    const prevEl = dir && this.last != null ? this.track.querySelector(`[data-c="${this.last}"]`) : null;
    if (rebuilt && prevEl) this.setY(center(prevEl), false);
    for (const x of this.track.querySelectorAll('.karaoke')) x.classList.remove('karaoke');
    for (const x of this.track.children) x.dataset.d = Math.min(4, Math.abs(+x.dataset.c - c));
    const el = this.track.querySelector(`[data-c="${c}"]`);
    if (el) this.setY(center(el), !!dir);
    this.last = c;
    if (st.playing) this.karaoke();
  },
  karaoke() {
    const el = this.track.querySelector(`[data-c="${st.chunk}"]`);
    const c = st.chunks[st.chunk];
    if (el && wrappable(c)) startKaraoke(el, playDur);
  },
  setY(y, anim) {
    const t = this.track;
    if (!anim) t.style.transition = 'none';
    t.style.transform = `translateY(${Math.round(y)}px)`;
    if (!anim) { void t.offsetWidth; t.style.transition = ''; }
  },
  wheel(d) { stepChunk(d); },
  key: chunkKeys,
};

const Cinema = {
  canPlay: true,
  mount() {
    stage.innerHTML = '<div class="cinema-view"><div class="cine-stage"></div></div><div class="cine-count"></div>';
    this.box = stage.querySelector('.cine-stage');
    this.count = stage.querySelector('.cine-count');
  },
  goTo(p) { st.chunk = chunkForBlock(p); this.render(0); },
  relayout() { this.render(0); },
  fit(c) {
    const b = S.size;
    if (!wrappable(c)) return c.kind === 'img' || c.kind === 'diagram' ? b : c.kind === 'math' ? b * 1.6 : b * 1.9;
    const len = Math.max(30, c.text.length);
    let f = b * 2.3 * Math.pow(150 / len, 0.33);
    if (c.kind === 'h') f *= 1.15;
    return clamp(f, b * 1.35, b * 3.4);
  },
  render(dir) {
    const c = st.chunks[st.chunk];
    for (const old of this.box.querySelectorAll('.cine-card:not(.leave)')) {
      if (!dir) { old.remove(); continue; }
      old.classList.add('leave');
      if (dir < 0) old.classList.add('back');
      setTimeout(() => old.remove(), 650);
    }
    const el = document.createElement('div');
    el.className = 'cine-card';
    if (c.kind === 'h') el.classList.add('h');
    if (c.kind === 'q') el.classList.add('q');
    if (c.text.length > 230 || c.kind === 'li') el.classList.add('left');
    el.innerHTML = c.html;
    el.style.fontSize = this.fit(c).toFixed(1) + 'px';
    if (wrappable(c) && !st.playing) {
      el.classList.add('reveal');
      wrapWords(el).forEach((w, i) => { w.style.animationDelay = Math.min(i * 24, 900) + 'ms'; });
    }
    if (dir) el.classList.add('enter', ...(dir < 0 ? ['back'] : []));
    this.box.append(el);
    if (dir) requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('enter', 'back')));
    this.el = el;
    this.count.textContent = `${(st.chunk + 1).toLocaleString()}  /  ${st.chunks.length.toLocaleString()}`;
    if (st.playing) this.karaoke();
  },
  karaoke() {
    const c = st.chunks[st.chunk];
    if (this.el && wrappable(c)) startKaraoke(this.el, playDur);
  },
  wheel(d) { stepChunk(d); },
  click(e) { if (!e.target.closest('a, label, input')) stepChunk(e.clientX < innerWidth * 0.3 ? -1 : 1); },
  key: chunkKeys,
};

const MODES = { column: Column, book: Book, focus: Focus, cinema: Cinema, prompter: Prompter };
const MODE_NAMES = Object.keys(MODES);

function setMode(name) {
  if (!MODES[name]) return;
  S.mode = name;
  saveSettings();
  if (!st.doc) return updateHud();
  pause();
  body.classList.remove('paused');
  karaokeChunk = -1;
  mode = MODES[name];
  stage.className = 'mode-' + name;
  stage.innerHTML = '';
  body.classList.toggle('can-play', !!mode.canPlay);
  mode.mount();
  mode.goTo(st.pos);
  updateHud();
  updateProgress();
}

// ---------- HUD, toast, settings ----------

let toastT = 0;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('on'), err ? 4200 : msg.length > 40 ? 3800 : 1700);
}

// The control bar comes up when the pointer goes to the bottom of the screen (or on a
// tap, a key, or when the reader opens), not for every movement over the text. The
// pointer itself hides after a moment of stillness, and shows again when moved.
const HUD_ZONE = 120; // px from the bottom edge that bring the bar up
let hudPeek = false, idleT = 0, hudT = 0;
function applyHud() { body.classList.toggle('hud-off', !S.hud && !hudPeek); }
function wake() {
  body.classList.remove('idle');
  clearTimeout(idleT);
  idleT = setTimeout(() => {
    if (hudPeek) return wake(); // not while the bar is up
    if (st.doc) body.classList.add('idle');
  }, 2200);
}
function poke() {
  wake();
  if (!hudPeek) { hudPeek = true; applyHud(); }
  clearTimeout(hudT);
  hudT = setTimeout(function settle() {
    if ($('#hud').matches(':hover') || themeMenu?.isOpen()) { hudT = setTimeout(settle, 2200); return; }
    hudPeek = false;
    applyHud();
  }, 2200);
}

function updateHud() {
  for (const b of document.querySelectorAll('#modes button')) b.classList.toggle('on', b.dataset.mode === S.mode);
  $('#v-size').textContent = S.size;
  $('#v-measure').textContent = S.measure >= FULL ? 'Full' : S.measure + 'ch';
  $('#v-lead').textContent = autoLead().toFixed(2);
  $('#v-font').textContent = FONTS[S.font][1];
  $('#v-theme').textContent = THEMES[S.theme];
  $('#v-align').textContent = S.align === 'justify' ? 'Justified' : 'Ragged';
  const p = $('#v-play');
  p.textContent = `${st.playing ? '❚❚' : '▶'}  ${S.wpm} wpm`;
  p.classList.toggle('on', st.playing);
}

function change(fn, msg, relayout = true) {
  fn();
  applyVars();
  saveSettings();
  if (relayout && mode) mode.relayout();
  if (msg) toast(msg());
}
const cycle = (list, v) => list[(list.indexOf(v) + 1) % list.length];
const leadMsg = () => `Line height ${autoLead().toFixed(2)}${S.leadAdj ? ` (auto ${S.leadAdj > 0 ? '+' : ''}${S.leadAdj.toFixed(2)})` : ' (auto)'}`;
const measureMsg = () => (S.measure >= FULL ? 'Full width' : `~${S.measure} characters per line${S.measure < 45 ? ' · short' : S.measure > 90 ? ' · long lines' : ''}${S.measure * chPx() > innerWidth - 96 ? ' · wider than the screen at this size' : ''}`) + ` · line height ${autoLead().toFixed(2)}`;
function changeWpm(d) {
  S.wpm = clamp(S.wpm + d, 80, 900);
  saveSettings();
  if (st.playing && mode !== Prompter) playDur = chunkMs(st.chunks[st.chunk]);
  updateHud();
  toast(`${S.wpm} words per minute`);
}

const ACT = {
  'size-': () => change(() => { S.size = clamp(S.size - 1, 12, 48); }, () => `Text ${S.size}px · line height ${autoLead().toFixed(2)}`),
  'size+': () => change(() => { S.size = clamp(S.size + 1, 12, 48); }, () => `Text ${S.size}px · line height ${autoLead().toFixed(2)}`),
  // Steps of 4 up to 120 characters, then 8 up to 240, then Full.
  'measure-': () => change(() => { S.measure = S.measure >= FULL ? MAX_MEASURE : clamp(S.measure - (S.measure > 120 ? 8 : 4), 36, MAX_MEASURE); }, measureMsg),
  'measure+': () => change(() => { S.measure = S.measure >= MAX_MEASURE ? FULL : clamp(S.measure + (S.measure >= 120 ? 8 : 4), 36, MAX_MEASURE); }, measureMsg),
  'lead-': () => change(() => { S.leadAdj = clamp(+(S.leadAdj - 0.05).toFixed(2), -0.5, 0.7); }, leadMsg),
  'lead+': () => change(() => { S.leadAdj = clamp(+(S.leadAdj + 0.05).toFixed(2), -0.5, 0.7); }, leadMsg),
  font: () => change(() => { S.font = cycle(Object.keys(FONTS), S.font); }, () => FONTS[S.font][1]),
  theme: () => { if (!themeMenu.isOpen()) poke(); themeMenu.toggle(); },
  'wpm-': () => changeWpm(-10),
  'wpm+': () => changeWpm(10),
  refresh: () => api?.refresh?.(),
  history: () => hist.toggle(),
  back: () => goBack(),
  forward: () => goForward(),
  align: () => change(() => { S.align = S.align === 'justify' ? 'left' : 'justify'; }, () => (S.align === 'justify' ? 'Justified' : 'Ragged right')),
  para: () => change(() => { S.para = S.para === 'indent' ? 'space' : 'indent'; }, () => (S.para === 'indent' ? 'Book indents' : 'Paragraph spacing')),
  hud: () => change(() => { S.hud = !S.hud; }, () => (S.hud ? 'Controls pinned' : 'Controls auto-hide'), false),
  play: togglePlay,
  open: () => pickFile(),
  sample: () => openSample(),
  help: () => {
    if ($('#help').hidden) renderHelp($('#help .keys'), PLATFORM, esc);
    $('#help').hidden = !$('#help').hidden;
  },
  notes: () => notes.toggle(),
  hide: () => (api ? api.hide() : toast('Esc hides the overlay in the desktop app')),
};

// ---------- background picker ----------

// Pointing at a swatch: the reader in that theme, nothing saved.
function previewTheme(t) {
  body.dataset.theme = t;
  const dark = DARK_THEMES.has(t);
  body.classList.toggle('dark', dark);
  body.classList.toggle('light', !dark);
}
let diagramT = 0;
function commitTheme(t) {
  if (!THEMES[t]) return;
  S.theme = t;
  applyVars();
  saveSettings();
  // Diagrams are drawn for a light or a dark page; redraw once the choice settles.
  clearTimeout(diagramT);
  diagramT = setTimeout(async () => { if (st.doc && await renderDiagrams(st.doc)) { buildDoc(); setMode(S.mode); } }, 400);
}
const themeMenu = initThemeMenu({
  names: THEMES,
  about: (t) => THEME_ROOM[t] || THEME_ABOUT[t],
  current: () => S.theme,
  preview: previewTheme,
  commit: commitTheme,
  anchor: () => $('#v-theme'),
  onClose: () => poke(),
});

// ---------- opening documents ----------

function setLoading(on, text = 'Reading…') {
  $('#loading').hidden = !on;
  $('#loading span').textContent = text;
}

// Ctrl+Alt+C: the reader comes up at once with a blank page while the app hands over
// its content, so the previous document never shows in the meantime.
let fetchTimer = 0;
function setFetching(on) {
  clearTimeout(fetchTimer);
  document.body.classList.toggle('fetching', on);
  if (on) { setLoading(true, 'Getting the page…'); fetchTimer = setTimeout(() => setFetching(false), 25000); }
  else if (!$('#loading span').textContent.startsWith('Reading')) setLoading(false);
}

// nav: 'back' / 'fwd' when moving through the documents already read (⌫, ⇧⌫).
async function openFile(f, nav = null) {
  if (f.update && st.doc && fileId(f) === fileId(st.file)) return updateFile(f);
  clearTimeout(fetchTimer);
  setLoading(true);
  try {
    const doc = await parseDocument(f, (p) => setLoading(true, `Reading… ${Math.round(p * 100)}%`), { resolveImage: imageResolver(f.path) });
    if (doc.blocks.some((b) => b.type === 'diagram')) { setLoading(true, 'Drawing diagrams…'); await renderDiagrams(doc); }
    if (!doc.blocks.length) throw new Error('No readable text found in this file.');
    await loadDoc(doc, f, nav);
  } catch (err) {
    console.error(err);
    toast(err.message || String(err), true);
  } finally {
    setLoading(false);
    document.body.classList.remove('fetching');
  }
}

// Announce new answers without taking focus or moving the reading position.
const answerNotice = $('#answer-ready');
let answerTimer;
function hideAnswer() {
  clearTimeout(answerTimer);
  answerNotice.hidden = true;
}
function answerReady() {
  clearTimeout(answerTimer);
  answerNotice.hidden = false;
  answerTimer = setTimeout(hideAnswer, 6500);
}
answerNotice.querySelector('button').onclick = () => {
  hideAnswer();
  const at = st.doc?.blocks.findLastIndex((b) => b.anchor?.startsWith('gr-turn'));
  if (at >= 0) { setPos(at); mode.goTo(at); }
};

// Keep the existing scroller and unchanged blocks, including live selections,
// loaded pictures and controls. A changed heading needn't replace the whole chat.
function refreshView(previousBlocks) {
  const article = stage.querySelector('article.doc');
  if (!article) return setMode(S.mode);
  const next = document.createElement('template');
  next.innerHTML = st.html;
  const old = [...article.children], fresh = [...next.content.children];
  for (let i = 0; i < fresh.length; i++) {
    // The mounted copy may have advanced beyond the stored snapshot.
    // Leave it in place when this block's serialized source is unchanged.
    const block = fresh[i].dataset.b;
    if (block && old[i]?.dataset.b === block && old[i].querySelector('[data-widget]') &&
        previousBlocks[block]?.html === st.doc.blocks[block]?.html) continue;
    if (!old[i]) article.append(fresh[i]);
    else if (!old[i].isEqualNode(fresh[i])) old[i].replaceWith(fresh[i]);
  }
  for (let i = fresh.length; i < old.length; i++) old[i].remove();
  if (mode === Book) mode.relayout();
  updateHud();
  updateProgress();
}

const sameText = (f) => new TextDecoder().decode(f.data).replace(/\bname="gr\w+"/g, '').replace(/\n---\n\n\*Read from [^\n]*\n$/, '');
async function updateFile(f) {
  try {
    const previous = st.file;
    if (sameText(f) === sameText(previous)) {
      if (previous.streaming && !f.streaming && f.chat) answerReady();
      else if (!f.auto) toast(f.streaming ? 'Up to date so far · still being written' : 'Already up to date');
      previous.streaming = f.streaming;
      return;
    }
    const doc = await parseDocument(f, () => {}, { resolveImage: imageResolver(f.path) });
    if (doc.blocks.some((b) => b.type === 'diagram')) await renderDiagrams(doc);
    if (st.file !== previous) { for (const url of doc.urls || []) URL.revokeObjectURL(url); return; }
    if (!doc.blocks.length) throw new Error('No readable text found this time; keeping what was here.');
    const turnsOf = (bs) => bs.flatMap((b, i) => (b.anchor?.startsWith('gr-turn') ? [i] : []));
    const pos = mode.sc ? probeBlock(mode.readY()) ?? st.pos : st.pos;
    const was = { blocks: st.doc.blocks, pos, top: blockEl(pos)?.getBoundingClientRect().top, playing: st.playing,
      chunk: st.chunk - chunkForBlock(pos),
      checked: [...stage.querySelectorAll('.gr-ui:not([data-widget]) input')].map((x) => x.checked) };
    await loadDoc(doc, f, null, (bs) => {
      const a = turnsOf(was.blocks), b = turnsOf(bs);
      a.forEach((i, k) => { if (was.blocks[i].open && b[k] != null) bs[b[k]].open = true; }); // unfolded prompts stay so
      const id = (x) => `${x?.type}:${x?.text || x?.src || ''}`, mine = id(was.blocks[was.pos]);
      if (id(bs[was.pos]) === mine) return was.pos;
      const near = bs.flatMap((x, i) => (id(x) === mine ? [i] : [])).sort((x, y) => Math.abs(x - was.pos) - Math.abs(y - was.pos))[0];
      return near ?? Math.min(was.pos, bs.length - 1);
    });
    if ((mode === Focus || mode === Cinema) && was.chunk > 0) {
      const next = chunkForBlock(st.pos) + was.chunk;
      if (st.chunks[next]?.block === st.pos) jumpChunk(next);
    }
    const now = blockEl(st.pos)?.getBoundingClientRect().top;
    if (mode.sc && was.top != null && now != null && st.doc.blocks[st.pos].text === was.blocks[was.pos].text) mode.sc.scrollTop += now - was.top;
    [...stage.querySelectorAll('.gr-ui:not([data-widget]) input')].forEach((x, i) => { if (was.checked[i]) x.checked = true; });
    if (was.playing) play();
    const more = turnsOf(st.doc.blocks).length - turnsOf(was.blocks).length;
    if (f.chat && !f.streaming && (f.auto || more > 0 || previous.streaming)) answerReady();
    else if (!f.auto) toast(f.streaming ? 'Updated · still being written' : 'Updated');
  } catch (err) {
    console.error(err);
    if (!f.auto) toast(err.message || String(err), true);
  }
}

// Relative image paths (./img/fig.png) are resolved next to the document and
// served by the main process. Only possible when we know where the file lives.
function imageResolver(path) {
  if (!api || !path) return null;
  // Windows paths (D:\docs\a.md) become file:///D:/docs/a.md, and back again below.
  const parts = path.replace(/\\/g, '/').split('/').map(encodeURIComponent);
  const base = 'file://' + (/^[A-Za-z]%3A$/.test(parts[0]) ? '/' + decodeURIComponent(parts[0]) + '/' + parts.slice(1).join('/') : parts.join('/'));
  return (src) => {
    try {
      const u = new URL(src, base);
      const p = decodeURIComponent(u.pathname).replace(/^\/([A-Za-z]:\/)/, '$1');
      return u.protocol === 'file:' ? (api.imageBase || 'app://local/__img?p=') + encodeURIComponent(p) : null;
    } catch { return null; }
  };
}

const BACK_MAX = 12;
const fileId = (f) => f?.url || f?.path || f?.name;
function goBack() {
  if (!st.back.length) return toast('Nothing to go back to · R shows everything you’ve read');
  openFile(st.back[st.back.length - 1], 'back');
}
function goForward() {
  if (!st.fwd.length) return toast('Nothing ahead');
  openFile(st.fwd[st.fwd.length - 1], 'fwd');
}

// place(blocks): where to open it, for a document read again (see updateFile).
async function loadDoc(doc, f, nav = null, place = null) {
  pause();
  for (const u of st.doc?.urls || []) URL.revokeObjectURL(u);
  // Reading a chat again (it has grown) replaces it; anything else is a step, like a browser's.
  if (st.file && fileId(st.file) !== fileId(f)) {
    if (nav === 'back') { st.back.pop(); st.fwd.push(st.file); }
    else if (nav === 'fwd') { st.fwd.pop(); st.back.push(st.file); }
    else { st.back.push(st.file); st.fwd = []; }
    st.back = st.back.slice(-BACK_MAX);
  }
  if (!place) hideAnswer();
  const previousBlocks = st.doc?.blocks;
  st.file = f;
  tidyTurns(doc);
  const at = place ? place(doc.blocks) : null;
  st.doc = doc;
  st.key =`${f.name}:${f.data.byteLength ?? f.data.length}`;
  buildDoc();
  let acc = 0;
  st.cum = doc.blocks.map((b) => { const v = acc; acc += (b.text || '').length; return v; });
  st.total = acc || 1;
  st.heads = doc.blocks.flatMap((b, i) => (/^h[1-3]$/.test(b.type) ? [i] : []));
  st.pos = clamp(store.get('gr:pos:' + st.key, 0), 0, doc.blocks.length - 1);
  // A Claude Code session or a Codex thread (documents the app writes for them).
  const agent = { claude: 'Claude', codex: 'Codex' }[/[\\/]glass-reader[\\/](claude|codex)[\\/]/.exec(f.path || '')?.[1]] || '';
  const fromClaude = !!agent;
  // A Claude conversation opens at its latest prompt; earlier turns are above it.
  // So does a chat captured from the browser (ChatGPT, Claude, Gemini).
  const isChat = fromClaude || (/[\\/]glass-reader[\\/]captures[\\/]/.test(f.path || '') && doc.blocks.some((b) => b.anchor?.startsWith('gr-turn')));
  const lastTurn = isChat ? doc.blocks.findLastIndex((b) => b.anchor?.startsWith('gr-turn')) : -1;
  if (lastTurn >= 0) st.pos = lastTurn;
  if (at != null) st.pos = clamp(at, 0, doc.blocks.length - 1);
  body.classList.remove('no-doc');
  $('#welcome').hidden = true;
  if (!place) $('#help').hidden = true;
  $('#v-title').textContent = doc.title;
  document.title = `${doc.title} — Glass Reader`;
  const h = historyEntry(doc, f, isChat, fromClaude);
  st.histId = h?.id || null;
  if (h) hist.record({ ...h, pct: Math.round(st.cum[st.pos] / st.total * 100) });
  if (place) refreshView(previousBlocks);
  else { await document.fonts.ready; setMode(S.mode); }
  api?.documentChanged?.(f);
  console.info(`opened "${doc.title}": ${doc.blocks.length} blocks, ${st.chunks.length} chunks, mode ${S.mode}, at block ${st.pos}, ${doc.blocks.filter((b) => b.type === 'table').length} tables, ${doc.blocks.filter((b) => b.type === 'img').length} images`);
  if (place) { /* updateFile says what changed */ }
  else if (f.gaps) toast(`${f.gaps} part${f.gaps > 1 ? 's' : ''} of this chat couldn’t be read · marked in the text`);
  else if (f.streaming) toast('Still being written · this updates when it’s finished');
  else if (isChat) {
    const n = doc.blocks.filter((b) => b.anchor?.startsWith('gr-turn')).length;
    const back = st.back.length && !nav;
    toast(n > 1 ? `Latest answer · ${n - 1} earlier above${back ? ' · Backspace goes back' : ''}`
      : back ? `${agent ? `${agent}’s answer` : 'The answer'} · Backspace returns to what you were reading` : agent ? `${agent}’s answer` : 'The answer');
  }
  else if (nav) toast(`${nav === 'back' ? '←' : '→'} ${doc.title}`);
  else if (st.pos > 0) toast(`Resumed at ${Math.round(st.cum[st.pos] / st.total * 100)}%`);
  notes.refresh();
}

// ---------- history ----------

const SITES = { 'chatgpt.com': 'ChatGPT', 'chat.openai.com': 'ChatGPT', 'claude.ai': 'Claude', 'gemini.google.com': 'Gemini', 'github.com': 'GitHub', 'docs.google.com': 'Google Docs' };
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

// What history keeps of a document: only what can be opened again (a file, a page's
// address, a Claude Code session, a capture saved on this device).
function historyEntry(doc, f, isChat, fromClaude) {
  const url = /^https?:/.test(f.url || '') ? f.url.replace(/#.*$/, '') : null;
  const path = api?.inPage ? null : f.path || null; // in a web page, "paths" are only labels
  if (!url && !path) return null;
  const captured = /[\\/]glass-reader[\\/]captures[\\/]/.test(f.path || '');
  // Its session, to open again (a Codex thread's id is "codex:<thread>").
  const thread = fromClaude ? /[\\/]thread-([\w-]+)\.md$/.exec(f.path)?.[1] : null;
  const session = fromClaude ? (thread ? 'codex:' + thread : /session-([\w-]+)\.md$/.exec(f.path)?.[1] || null) : null;
  const kind = fromClaude ? 'claude' : isChat ? 'chat' : captured || url ? 'page' : 'file';
  const host = url ? hostOf(url) : '';
  const site = fromClaude ? (thread ? 'Codex' : 'Claude Code') : SITES[host] || host
    || (captured ? (isChat ? 'Chat' : 'Web page') : (f.name.match(/\.(\w+)$/)?.[1] || '').toUpperCase());
  // A capture's file is new each time on a phone; the chat itself is the same one.
  const id = url || (session ? 'claude:' + session : captured ? `${kind}:${doc.title}` : path);
  return { id, title: doc.title, kind, site, url, path, session };
}

async function reopen(e) {
  if (e.session && api?.openClaude && !api.inPage) {
    const err = await api.openClaude(e.session);
    if (!err) return;
  }
  if (api?.inPage) {
    if (e.url && api.navigate) return api.navigate(e.url);
    return toast('That one can’t be opened from here.', true);
  }
  if (e.path && api?.readPath) {
    const d = await api.readPath(e.path);
    if (d) return openFile(e.url ? { ...d, url: e.url } : d);
  }
  if (e.url) { window.open(e.url, '_blank', 'noopener'); return toast('No copy kept here: opened the page in your browser'); }
  toast(e.kind === 'file' ? 'That file has moved or was deleted.' : 'That one is no longer saved on this device.', true);
}

const hist = initHistory({
  store, toast, reopen,
  current: () => (st.doc ? st.histId : null),
  hint: PLATFORM === 'extension' ? 'Another page opens in this tab; click Glass Reader there to read it.' : '',
});

function renderRecents() {
  const box = $('#recents');
  const rec = hist.list().slice(0, 5);
  box.innerHTML = rec.length ? '<h3>Continue reading <button data-act="history">All history <kbd>R</kbd></button></h3>' : '';
  for (const r of rec) {
    const b = document.createElement('button');
    b.innerHTML = `<span>${esc(r.title)}</span><span>${r.site ? esc(r.site) + ' · ' : ''}${r.pct || 0}%</span>`;
    b.onclick = () => reopen(r);
    box.append(b);
  }
}

async function pickFile() {
  if (api) {
    const d = await api.openDialog();
    if (d) openFile(d);
  } else $('#file').click();
}
async function openSample() {
  const res = await fetch(new URL('../samples/guide.md', import.meta.url));
  openFile({ name: 'guide.md', data: new Uint8Array(await res.arrayBuffer()) });
}
function showWelcome() {
  renderRecents();
  $('#welcome').hidden = false;
}

// ---------- Claude session picker ----------

// Two tabs: Open now (what's running, or what one window has open) and History (the
// sessions and threads that ended), fetched when you first switch to it.
const picker = { list: [], open: [], history: null, tab: 'open', title: '', sel: 0 };
// Small marks for what each entry is (simple shapes, drawn in the theme's colours).
const MARKS = {
  file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5.2L12.5 5v9.5H4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9 1.7V5.3h3.4M6 8.5h4.5M6 11h4.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  claude: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  codex: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.3l5.8 3.35v6.7L8 14.7l-5.8-3.35v-6.7z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M6 6.3L7.8 8 6 9.7M8.6 10h1.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (!t) return '';
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
};
// The list: running sessions and threads, or { title, items }: what one app's window
// has open (VS Code: its files, Claude Code sessions, Codex threads).
function showPicker(data) {
  const titled = data && !Array.isArray(data);
  picker.open = (titled ? data.items : data) || [];
  picker.title = titled ? `Open in ${data.title || 'that window'}` : 'Claude Code and Codex';
  picker.history = null;
  drawPicker('open');
}
async function drawPicker(tab) {
  picker.tab = tab;
  if (tab === 'history' && !picker.history) picker.history = (await api?.claudeHistory?.()) || [];
  picker.list = tab === 'history' ? picker.history : picker.open;
  picker.sel = 0;
  $('#picker-title').textContent = tab === 'history' ? 'History' : picker.title;
  for (const b of document.querySelectorAll('#picker-tabs button')) {
    b.classList.toggle('on', b.dataset.tab === tab);
    b.setAttribute('aria-selected', b.dataset.tab === tab);
  }
  // Grouped by app (VS Code, Terminal, the ChatGPT app…), then by what each is: files,
  // Claude Code, Codex. The app holding what you're looking at comes first, then the
  // most recently used. picker.list follows the order shown, so 1–9 and ↑↓ match it.
  const KIND_ORDER = { file: 0, claude: 1, codex: 2 };
  const kindOf = (s) => s.kind || (String(s.sessionId).startsWith('codex:') ? 'codex' : 'claude');
  const groups = new Map();
  for (const s of picker.list) {
    const [app, ...rest] = String(s.where || 'Other').split(' · ');
    if (!groups.has(app)) groups.set(app, []);
    groups.get(app).push({ s, place: rest.join(' · ') });
  }
  const rank = (g) => [g.some((x) => x.s.active) ? 1 : 0, Math.max(0, ...g.map((x) => x.s.at || 0))];
  const ordered = [...groups].sort(([, a], [, b]) => { const [x1, y1] = rank(a), [x2, y2] = rank(b); return x2 - x1 || y2 - y1; });
  for (const [, g] of ordered) g.sort((a, b) => (b.s.active - a.s.active) || KIND_ORDER[kindOf(a.s)] - KIND_ORDER[kindOf(b.s)] || (b.s.at || 0) - (a.s.at || 0));
  picker.list = ordered.flatMap(([, g]) => g.map((x) => x.s));

  const box = $('#picker-list');
  box.innerHTML = '';
  if (!picker.list.length) {
    box.innerHTML = `<p class="empty">${tab === 'history' ? 'Nothing from the last two weeks.' : 'Nothing is open: no Claude Code session is running and no Codex is working. History has the ones that ended.'}</p>`;
  }
  let i = 0;
  for (const [app, g] of ordered) {
    for (const { s, place } of g) {
      const n = i++;
      const kind = kindOf(s), file = kind === 'file';
      const what = file ? (s.preview ? 'Markdown preview' : 'File') : kind === 'codex' ? 'Codex' : 'Claude Code';
      const state = s.active ? 'Showing now' : s.status === 'busy' ? 'Working…' : s.unsaved ? 'Unsaved' : s.open ? 'Open in a tab' : '';
      // The mark says what it is; the line starts with where it's from, highlighted.
      const rest = [place, s.preview ? 'Markdown preview' : '', s.project !== s.name && s.project, s.unsaved && s.active ? 'unsaved' : '', ago(s.at), s.words ? `${s.words.toLocaleString()} words` : ''].filter(Boolean).join(' · ');
      const b = document.createElement('button');
      b.className = 'sess' + (s.words || file ? '' : ' none');
      b.innerHTML = `<span class="kmark k-${kind}" title="${esc(what)}">${MARKS[kind] || MARKS.claude}<em>${n < 9 ? n + 1 : ''}</em></span>
        <span class="main"><span class="top"><span class="name">${esc(s.name)}</span>${state ? `<span class="state${s.active ? ' now' : ''}">${esc(state)}</span>` : ''}</span>
        <span class="meta"><b class="src">${esc(app)}</b>${rest ? ` ${place ? '' : '· '}${esc(rest)}` : ''}</span>
        <span class="prompt">${s.prompt ? esc(s.prompt) : file ? '' : s.words ? (kind === 'codex' ? 'Codex’s answer' : 'Claude’s answer') : 'No answers yet'}</span></span>`;
      b.onclick = () => pickSession(n);
      b.onmousemove = () => { if (picker.sel !== n) { picker.sel = n; markPicker(); } };
      box.append(b);
    }
  }
  $('#picker').hidden = false;
  markPicker();
}
for (const b of document.querySelectorAll('#picker-tabs button')) b.onclick = () => drawPicker(b.dataset.tab);
function markPicker() {
  [...document.querySelectorAll('#picker-list .sess')].forEach((b, i) => b.classList.toggle('sel', i === picker.sel));
  document.querySelectorAll('#picker-list .sess')[picker.sel]?.scrollIntoView({ block: 'nearest' });
}
const pickerOpen = () => !$('#picker').hidden;
function closePicker() { $('#picker').hidden = true; }
async function pickSession(i) {
  const s = picker.list[i];
  if (!s) return;
  if (!s.words && s.kind !== 'file') return toast('That session has no answers yet.', true);
  closePicker();
  if (s.kind === 'file') setFetching(true);
  const err = await api.openClaude(s.sessionId);
  if (err) { setFetching(false); toast(err, true); }
}
async function openPicker() {
  if (!api) return;
  showPicker(await api.claudeSessions());
}
function pickerKey(e) {
  const k = e.key;
  const n = picker.list.length;
  if (k === 'Escape' || k === 'c' || k === 'C') { closePicker(); if (!st.doc && k === 'Escape') ACT.hide(); return; }
  if (k === 'ArrowRight' || k === 'ArrowLeft' || k === 'h' || k === 'H') drawPicker(k === 'ArrowLeft' ? 'open' : k === 'ArrowRight' ? 'history' : picker.tab === 'open' ? 'history' : 'open');
  else if (k === 'ArrowDown' || k === 'j' || k === 'Tab') { picker.sel = (picker.sel + 1) % Math.max(1, n); markPicker(); }
  else if (k === 'ArrowUp' || k === 'k') { picker.sel = (picker.sel - 1 + n) % Math.max(1, n); markPicker(); }
  else if (k === 'Enter') pickSession(picker.sel);
  else if (/^[1-9]$/.test(k)) pickSession(+k - 1);
  else return;
  e.preventDefault();
}

// ---------- input ----------

// The keys are listed in keys.js (which also draws the ? sheet). In order: whatever is
// open on top gets them first (background picker, history, session picker), then the
// keys that work with no document, then the document's own.
const BIND = bindings(PLATFORM);
addEventListener('keydown', (e) => {
  if (viewer.open) {
    if (e.key === 'Escape') { e.preventDefault(); viewer.close(); }
    if (['+', '=', '-'].includes(e.key)) zoomPicture(e.key !== '-');
    return;
  }
  if (e.target.closest?.('input, textarea, select')) return;
  const k = e.key;
  const lower = k.length === 1 ? k.toLowerCase() : k;
  if (e.ctrlKey && lower === 'q') { e.preventDefault(); return api ? api.quit() : undefined; }
  if (e.ctrlKey && lower === 'o') { e.preventDefault(); return pickFile(); }
  // Alt+← / Alt+→: back and forward, as in a browser.
  if (e.altKey && !e.ctrlKey && !e.metaKey && (k === 'ArrowLeft' || k === 'ArrowRight')) { e.preventDefault(); return k === 'ArrowLeft' ? goBack() : goForward(); }
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  if (themeMenu.isOpen()) { if (themeMenu.key(e)) e.preventDefault(); return; }
  if (hist.isOpen()) { if (hist.key(e)) e.preventDefault(); return; }
  if (pickerOpen()) return pickerKey(e);
  if (lower === 'c' && api) return openPicker();
  if (k === 'Escape') {
    if (!$('#help').hidden) { $('#help').hidden = true; return; }
    if (st.playing) return pause();
    return ACT.hide();
  }
  if (k === '?') return ACT.help();
  if (!$('#help').hidden) $('#help').hidden = true; // any other key puts the sheet away and does its thing
  if (k === '/' && api?.inPage && !e.isComposing && !e.target.isContentEditable) {
    const ask = $('#v-ask');
    if (ask && !ask.hidden) {
      e.preventDefault();
      if (!e.repeat) {
        if (ask.getAttribute('aria-expanded') === 'true') $('#next-prompt').focus();
        else ask.click();
      }
      return;
    }
  }
  if (lower === 'r') { e.preventDefault(); return hist.open(); }
  if (lower === 'm') return notes.toggle();
  if (lower === 's' && notes.hasSelection()) { e.preventDefault(); return notes.addSelection(); }
  if (lower === 'n' && st.inbox && api) { st.inbox = false; return api.openInbox(); }
  if (k === 'Backspace') { e.preventDefault(); return e.shiftKey ? goForward() : goBack(); }
  if (lower === 'o') return pickFile();
  if (!st.doc) return;
  if (/^[1-5]$/.test(k)) { setMode(MODE_NAMES[+k - 1]); toast(MODE_NAMES[+k - 1][0].toUpperCase() + MODE_NAMES[+k - 1].slice(1)); return; }
  const row = BIND.get(lower) || BIND.get(k);
  if (row) { e.preventDefault(); return ACT[typeof row.act === 'function' ? row.act(e) : row.act](); }
  if (mode?.key(e)) e.preventDefault();
});

let wheelAcc = 0, wheelT = 0, wheelCool = 0;
stage.addEventListener('wheel', (e) => {
  if (!mode?.wheel) return;
  e.preventDefault();
  const now = performance.now();
  if (now - wheelT > 350) wheelAcc = 0;
  wheelT = now;
  if (now < wheelCool) return;
  wheelAcc += e.deltaY || e.deltaX;
  if (Math.abs(wheelAcc) >= 60) {
    mode.wheel(Math.sign(wheelAcc));
    wheelAcc = 0;
    wheelCool = now + 240;
  }
}, { passive: false });

// Keep the inline preview mounted so opening a diagram never repaginates the book.
const viewer = document.createElement('dialog');
viewer.id = 'image-viewer';
viewer.setAttribute('aria-label', 'Image viewer');
viewer.innerHTML = '<div><button type="button" aria-pressed="false">Zoom in</button><button type="button">Close</button></div><section></section>';
document.body.append(viewer);
const [zoomImage, closeImage] = viewer.querySelectorAll('button');
const imagePane = viewer.querySelector('section');
function zoomPicture(on) {
  zoomImage.setAttribute('aria-pressed', String(on));
  zoomImage.textContent = on ? 'Fit to window' : 'Zoom in';
  imagePane.classList.toggle('zoomed', on);
  imagePane.scrollLeft = (imagePane.scrollWidth - imagePane.clientWidth) / 2;
  imagePane.scrollTop = (imagePane.scrollHeight - imagePane.clientHeight) / 2;
}
zoomImage.onclick = () => zoomPicture(!imagePane.classList.contains('zoomed'));
closeImage.onclick = () => viewer.close();
viewer.onclick = (e) => {
  if (e.target === viewer) viewer.close();
  else if (imagePane.contains(e.target)) zoomImage.click();
};
viewer.onclose = () => { if (!viewer.open) imagePane.replaceChildren(); };
function viewPicture(target) {
  const source = target.closest('img, .pic, svg[aria-haspopup="dialog"]');
  if (!source || source.closest('a,label,button,[data-widget="live"]')) return false;
  pause();
  const copy = source.cloneNode(true);
  copy.removeAttribute('tabindex');
  copy.removeAttribute('aria-haspopup');
  if (source.localName === 'canvas') copy.getContext('2d').drawImage(source, 0, 0);
  if (source.shadowRoot) {
    const drawing = source.shadowRoot.querySelector('svg').cloneNode(true);
    drawing.style.cssText += ';width:100%;height:100%;max-height:none';
    copy.attachShadow({mode:'open'}).append(drawing);
  }
  imagePane.replaceChildren(copy);
  viewer.showModal();
  zoomPicture(false);
  return true;
}
stage.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && viewPicture(e.target)) {
    e.preventDefault();
    e.stopPropagation();
  }
});

stage.addEventListener('click', (e) => {
  const more = e.target.closest('.pq-more');
  if (more) { togglePrompt(more); return; }
  const a = e.target.closest('a[href]');
  if (a) { e.preventDefault(); window.open(a.href, '_blank', 'noopener'); return; }
  if (getSelection().toString()) return;
  if (viewPicture(e.target)) return;
  if (e.target.closest('[data-widget], .gr-ui label, .gr-ui input')) return; // answering a quiz, not turning the page
  mode?.click?.(e);
});

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act], [data-mode]');
  if (!b) {
    if (e.target.id === 'help') $('#help').hidden = true;
    if (e.target.id === 'picker') closePicker();
    return;
  }
  if (b.dataset.mode) setMode(b.dataset.mode);
  else ACT[b.dataset.act]?.();
});

addEventListener('mousemove', (e) => {
  // Synthetic moves are taps (ios/overlay.js turns a touch into one): those show the bar.
  if (!e.isTrusted || e.clientY >= innerHeight - HUD_ZONE) poke();
  else wake();
}, { passive: true });

// Some sites let their pages show no picture that comes as data (Claude's does), and the
// reader is part of the page there. The same picture, painted instead of loaded: null when
// it can't be. A drawing goes in its own root, with nothing in it that could run or load.
async function paintPic(img) {
  const m = /^data:(image\/[\w+.-]+)((?:;[\w=-]+)*?)(;base64)?,([\s\S]*)$/i.exec(img.src);
  if (!m) return null;
  const bytes = m[3] ? Uint8Array.from(atob(m[4]), (c) => c.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(m[4]));
  let el;
  if (/svg/i.test(m[1])) {
    const svg = document.importNode(new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'image/svg+xml').documentElement, true);
    if (svg.localName !== 'svg') return null;
    svg.querySelectorAll('script, foreignObject, iframe, animate[attributeName*="href"], set[attributeName*="href"]').forEach((x) => x.remove());
    for (const x of [svg, ...svg.querySelectorAll('*')]) for (const a of [...x.attributes]) if (/^on/i.test(a.name) || (/href$/i.test(a.name) && !/^(#|data:image\/(png|jpe?g|gif|webp))/i.test(a.value.trim()))) x.removeAttribute(a.name);
    svg.style.cssText += ';display:block;max-width:100%;height:auto;max-height:var(--preview-height,none);margin:0 auto';
    el = document.createElement('span');
    el.attachShadow({ mode: 'open' }).append(svg);
  } else {
    const bmp = await createImageBitmap(new Blob([bytes], { type: m[1] }));
    el = document.createElement('canvas');
    el.width = bmp.width;
    el.height = bmp.height;
    el.getContext('2d').drawImage(bmp, 0, 0);
  }
  el.className = `pic ${img.className}`.trim();
  el.style.cssText = img.style.cssText;
  el.tabIndex = 0;
  el.setAttribute('aria-haspopup', 'dialog');
  if (img.alt) { el.setAttribute('role', 'img'); el.setAttribute('aria-label', img.alt); }
  return el;
}

// Image diagnostics (visible with GR_DEBUG=1).
document.addEventListener('error', async (e) => {
  if (e.target.tagName !== 'IMG') return;
  const pic = e.target.src.startsWith('data:') ? await paintPic(e.target).catch(() => null) : null;
  if (pic) { e.target.replaceWith(pic); return; }
  console.warn('image failed to load:', e.target.src.slice(0, 140));
  // A picture that won't load (an expired or blocked link): its caption stays, the broken box goes.
  if (e.target.closest('figure, .chunk, .cine-card')) e.target.style.display = 'none';
}, true);
document.addEventListener('load', (e) => {
  if (e.target.tagName === 'IMG') console.debug('image loaded:', e.target.src.slice(0, 80), e.target.naturalWidth + 'x' + e.target.naturalHeight);
}, true);

let resizeT = 0;
addEventListener('resize', () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => { applyVars(); mode?.relayout(); }, 150);
});

// drag & drop
let dragDepth = 0;
addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('#dropzone').hidden = false; });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dropzone').hidden = true; } });
addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dropzone').hidden = true;
  const file = e.dataTransfer.files[0];
  if (!file) return;
  openFile({ name: file.name, data: new Uint8Array(await file.arrayBuffer()), path: (await api?.pathForFile(file)) || null });
});

$('#file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (file) openFile({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
  e.target.value = '';
});

// ---------- notes ----------

// A document's notes stay with it: by file path (a Claude session's document keeps its
// path as the conversation grows), else by title.
const docIdentity = () => (st.doc ? { id: st.file?.path || st.doc.title || st.file?.name || '', title: st.doc.title || st.file?.name || 'Untitled' } : null);

// Back to a kept passage. Blocks can shift (a Claude conversation grows, a file changes),
// so check that the block still holds the text, and look for it if not.
function jumpToClip(block, text) {
  if (!st.doc) return;
  const norm = (x) => (x || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const probe = norm(text).slice(0, 60);
  const has = (i) => i != null && i >= 0 && i < st.doc.blocks.length && norm(st.doc.blocks[i].text).includes(probe.slice(0, 40));
  let b = has(block) ? block : st.doc.blocks.findIndex((_, i) => has(i));
  if (b < 0) b = block != null && block < st.doc.blocks.length ? block : -1;
  if (b < 0) return toast('That passage is no longer in this document');
  setPos(b);
  mode?.goTo(b);
  const el = blockEl(b);
  if (el) { el.classList.remove('note-flash'); void el.offsetWidth; el.classList.add('note-flash'); }
}

const notes = initNotes({
  store, toast, doc: docIdentity, jump: jumpToClip,
  // Shown at the panel's foot, so you know where your notes are.
  where: api?.dataDir ? `${api.dataDir}${api.dataDir.includes('\\') ? '\\' : '/'}notes.json` : api?.storageName || '',
});

// ---------- boot ----------

body.classList.add('no-doc');
applyVars();
showWelcome();
poke();

if (api) {
  api.onOpen((d) => openFile(d));
  api.onError((m) => toast(m, true));
  api.onShown(() => {
    poke();
    setTimeout(() => console.debug(`shown: focus=${document.hasFocus()} size=${innerWidth}x${innerHeight}`), 500);
  });
  api.onRequestOpen(() => pickFile());
  api.onPicker((list) => { setFetching(false); showPicker(list); });
  api.onFetching?.(() => setFetching(true));
  api.onFetchingOff?.(() => setFetching(false));
  if (api.refresh) $('#v-refresh').hidden = false;
  api.onRefreshing?.((on) => $('#v-refresh').classList.toggle('spin', !!on));
  api.onToast?.((m) => toast(m));
  // Changed in another tab or site (the extension): take it over here too.
  api.onStored?.((k, v) => {
    if (!SHARED.test(k) || v == null) return;
    try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ }
    if (k === 'gr:settings') {
      const was = S.mode;
      Object.assign(S, DEFAULTS, v);
      applyVars();
      if (st.doc && S.mode !== was) setMode(S.mode);
      else mode?.relayout();
    } else if (k === 'gr:history') hist.reload();
    else notes.reload();
  });
  api.onInbox(() => { st.inbox = true; toast('Claude finished a new answer · press N to read it'); });
  const showWall = (url) => {
    if (!url) return;
    const img = $('#wall');
    img.onload = () => $('#bg').classList.add('has-wall');
    img.src = url;
  };
  api.wallpaper().then(showWall);
  api.onWallpaper?.(showWall); // Windows: a new picture of the screen each time the reader comes up
  api.ready();
}

// expose for debugging in devtools
window.__gr = { st, S, setMode, openSample, openFile, showPicker, hist, themeMenu };
