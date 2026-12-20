// Made-up pages where the source and the screen disagree, or that the reader has no code
// for. Each says what must be read (text), what must not (absent: a value the page no
// longer shows), and what must be there exactly once (once: nothing read twice).

'use strict';

const NONCE = 'test-nonce-123';
const CSP = { 'content-security-policy': `default-src 'self'; script-src 'nonce-${NONCE}'; img-src * blob: data:; style-src 'self' 'unsafe-inline'` };
const page = (title, body, css = '') => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{margin:0;font:16px/1.5 system-ui;background:#fff;color:#222}main{display:block;max-width:820px;margin:0 auto;padding:20px}${css}</style></head><body>${body}</body></html>`;
const script = (js) => `<script nonce="${NONCE}">${js}</script>`;
const para = (topic) => `<p>The ${topic} chapter explains how the parts fit together, what can go wrong when one of them is missing, and how to tell early that it has.</p>
<p>Nothing about ${topic} needs special tools: a notebook, some patience and an honest look at the numbers will do for most people.</p>`;

// A card as a page draws it: a caption, a big figure, two tinted boxes, a slider moved by
// hand, a chart its code drew. cls: what this site calls things.
const card = (value, c = 'x') => `<div class="${c}-1" style="display:flex;flex-direction:column;gap:8px;border:1px solid #ccc;border-radius:14px;padding:16px">
  <span class="${c}-2" style="display:block;font-size:12px;color:#777">Planned split</span>
  <div class="${c}-3" style="display:flex;justify-content:space-between"><div><span style="display:block;font-size:30px"><strong>${value * 20}</strong> GiB</span></div><div><span style="display:block">of 400 GiB in all</span></div></div>
  <div style="display:flex"><div style="background:rgb(217,119,50);padding:8px;flex:1">Linux side</div><div style="background:rgb(52,120,197);padding:8px;flex:1">Windows side</div></div>
  <div id="knob" role="slider" tabindex="0" aria-label="Share" aria-valuemin="1" aria-valuemax="12" aria-valuenow="${value}"><span style="display:block;height:6px;background:#ddd"></span></div>
  <svg width="300" height="90" viewBox="0 0 300 90"><rect x="10" y="20" width="${value * 20}" height="30" style="fill:rgb(13,148,136)"></rect><text x="10" y="75">Bar for ${value} shares</text></svg>
</div>`;
// The same card as ChatGPT's source has it, still at its first setting (3 → 60 GiB).
const CARD_SRC = `{@body const [n,setN]=DIL.useState(3)}
<card gap={3}>
  <caption>Planned split</caption>
  <row><title size="2xl">**{n*20}** GiB</title><text>of 400 GiB in all</text></row>
  <row><box background="#d97732">Linux side</box><box background="#3478c5">Windows side</box></row>
  <slider label="Share" min={1} max={12} value={n} onChange={setN}/>
</card>`;

const ids = ['11111111-aaaa-4bbb-8ccc-000000000001', '11111111-aaaa-4bbb-8ccc-000000000002', '11111111-aaaa-4bbb-8ccc-000000000003', '11111111-aaaa-4bbb-8ccc-000000000004'];
const ASK1 = 'How should I split the disk between the two systems?', ASK2 = 'And what should I check before I start?';
const INTRO = 'Give each system the space its own programs need, and leave some of the disk unassigned for later.';
const OUTRO = 'You can move the border again afterwards, though it takes a restart and some waiting.';
const CHECKS = ['Back up everything you would miss.', 'Plug the laptop into the mains.', 'Write down the recovery key before anything else.'];
// Narrow number markers beside prose, followed by a genuine comparison row.
const STEPS = `<stack>
<row gap={3}><box background="tertiary" align="center" radius="full"><text>01</text></box><box flex={1}><title>Read the first paper</title><caption>Start with the simplest experiment and review its assumptions.</caption></box></row>
<row gap={3}><stack><box background="tertiary" align="center" radius="full"><text>02</text></box><divider/></stack><box><title>Build a small prototype</title><caption>Compare your results with the original study.</caption></box></row>
<row><box background="secondary"><text>Control group</text></box><box background="secondary"><text>Test group</text></box></row>
</stack>`;
const gptConversation = (title) => {
  const mapping = { root: { message: null, parent: null } };
  let parent = 'root';
  const add = (id, role, parts) => { mapping[id] = { id, parent, message: { id, author: { role }, recipient: 'all', channel: role === 'assistant' ? 'final' : undefined, content: { content_type: 'text', parts } } }; parent = id; };
  add(ids[0], 'user', [ASK1]);
  // The last part is of a kind no reader has seen.
  add(ids[1], 'assistant', [`${INTRO}\n\n${CARD_SRC}\n\n${OUTRO}\n\nEstimated remaining capacity after installation is 327 GB.`, { content_type: 'fancy_note', title: 'Rule of thumb', text: 'Keep a fifth of every disk empty.' }, { content_type: 'capacity_report', rows: [{ label: 'Unused sectors', value: 0 }, { label: 'Delta', value: -2.5, unit: 'GiB' }] }]);
  add(ids[2], 'user', [ASK2]);
  add(ids[3], 'assistant', [`${CHECKS.map((c) => `- ${c}`).join('\n')}\n\n{@body const [ok,setOk]=DIL.useState(false)}\n{#if ok}\n<text>All checks are done already.</text>\n{:else}\n<text>Three checks are still open.</text>\n{/if}\n\n${STEPS}`]);
  return { title, current_node: parent, mapping };
};
const checksHtml = `<ul>${CHECKS.map((c) => `<li>${c}</li>`).join('')}</ul><div>Three checks are still open.</div>`;

// ChatGPT as its page is now; a third answer is being written, which its API doesn't have.
// Small live results and controls can be the only evidence of the current view.
// High-resolution source logos are displayed as tiny inline citations.
const sourceLogo = '<img width="16" height="16" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2296%22 height=%2296%22%3E%3Ccircle cx=%2248%22 cy=%2248%22 r=%2248%22/%3E%3C/svg%3E">';
const settings = `<div role="tablist"><button role="tab" aria-selected="false">Old</button><button role="tab" aria-selected="true">Revised</button></div>
<button aria-pressed="true">Binary units</button><button aria-pressed="false">Decimal units</button>
<div role="switch" aria-label="Backups" aria-checked="true"></div>
<output>42 GB</output><input type="password" value="hidden-secret">`;
const gptNow = page('Disk split | ChatGPT', `<main><div data-app-action-timeline-scroll style="height:100vh;overflow-y:auto">
${[[ASK1, `<p>${INTRO}</p>${card(7)}<p>${OUTRO}</p><p>Estimated remaining capacity after installation is 247 GB.</p><p>Keep a fifth of every disk empty.</p>`, 0], [ASK2, checksHtml + settings, 2]].map(([q, a, i]) => `<div data-virtualized-turn><div data-chatgpt-search-message-ids="${ids[i]}"><div data-user-message-bubble>${q}</div></div></div>
<div data-virtualized-turn><div data-turn-activity-window>Thought about the disk for a while</div><div data-chatgpt-selection-message-id="${ids[i + 1]}"><div ${i ? 'class="new-layout"' : 'data-markdown-text-style="assistant-message"'}>${a}</div></div><button>Copy</button></div>`).join('\n')}
<div data-virtualized-turn><div><div data-user-message-bubble>Which of the two goes first?</div></div></div>
<div data-virtualized-turn><div><div data-markdown-text-style="assistant-message"><p>Windows goes first, because its installer overwrites the start-up entry. <a href="https://paper.example/study"><span>${sourceLogo}</span>Research paper</a><span data-testid="web-citation-pill"><a href="https://archive.example/info">${sourceLogo}</a></span></p>
<div style="display:flex;gap:8px;align-items:center">${sourceLogo}<div><a href="https://paper.example/code">Reference implementation</a><div>Code and examples</div></div></div></div></div></div>
<button aria-label="Stop generating">■</button><div style="height:900px"></div></div></main>`);
// The same chat after a redesign that renamed everything.
const gptRenamed = page('Disk split, renamed | ChatGPT', `<nav><a href="/c/1">${ASK1}</a><a href="/c/2">Another chat</a></nav><main><div class="zq1">
${[[ASK1, `<p>${INTRO}</p>${card(7, 'zq')}<p>${OUTRO}</p><p>Estimated remaining capacity after installation is 247 GB.</p><p>Keep a fifth of every disk empty.</p>`], [ASK2, checksHtml]].map(([q, a]) => `<section class="zq2"><div class="zq3"><span>${q}</span></div></section><section class="zq2"><div class="zq4">${a}</div><button>Copy</button></section>`).join('\n')}</div></main>`);

// Claude: a kind of block nobody knows, and a chart only the page has.
const CLAUDE = '22222222-aaaa-4bbb-8ccc-00000000000a', CQ = 'Chart my running distances and tell me what stands out.';
const C1 = 'Here is every week since the spring, with the longest run marked.', C2 = 'The jump in week nine stands out, and it is also when your rest days stopped.';
// A stored picture must not count as the chart, or hide an inaccessible embed.
const PHOTO = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const claudeConversation = {
  name: 'Running', current_leaf_message_uuid: 'm2', chat_messages: [
    { uuid: 'm1', parent_message_uuid: 'root', sender: 'human', content: [{ type: 'text', text: CQ }] },
    { uuid: 'm2', parent_message_uuid: 'm1', sender: 'assistant', content: [{ type: 'thinking', thinking: 'Look at the weeks one by one.' }, { type: 'text', text: C1 + '\n\n![Route](' + PHOTO + ')' }, { type: 'novel_card', title: 'Longest run', body: 'Week nine, twenty-one kilometres in one go.' }, { type: 'text', text: C2 }] },
  ],
};
const DRAW = (id) => script(`const c=document.getElementById('${id}'),g=c.getContext('2d');g.fillStyle='#378add';[40,70,55,90].forEach((h,i)=>g.fillRect(20+i*60,100-h,40,h));`);
const claudePage = page('Running - Claude', `<main><div data-testid="user-message"><p>${CQ}</p></div>
<div data-is-streaming="false"><div>Look at the weeks one by one.</div><div class="standard-markdown"><p>${C1}</p></div><img src="${PHOTO}" width="80" height="60"><canvas id="runs" width="300" height="120"></canvas><iframe title="Training map" width="300" height="100" srcdoc=""></iframe><div>Week nine, twenty-one kilometres in one go.</div><div class="standard-markdown"><p>${C2}</p></div></div></main>${DRAW('runs')}`);

// A chat site the reader has never heard of.
const otherChat = page('Garden plans', `<header>Sprout <a href="/pricing">Pricing</a></header><main><div class="chat-log">
<div class="chat-user-message"><p>When do I plant the beans?</p></div>
<div class="chat-assistant-message"><p>After the last frost, when the soil stays above twelve degrees at night for a week.</p>${card(5, 'sp')}<button>Regenerate</button></div>
<div class="chat-user-message"><p>And the tomatoes?</p></div>
<div class="chat-assistant-message"><p>Two weeks later than the beans, and only once they have hardened off outdoors.</p><canvas id="temps" width="300" height="120"></canvas></div>
</div><textarea placeholder="Ask Sprout"></textarea></main>${DRAW('temps')}`);

// A dashboard: no article, no chat. Cards, a control, a chart, a web component, a hidden menu.
const dashboard = page('Solar panel monitor', `<nav><a href="/">Start</a><a href="/logout">Sign out of monitor</a></nav><main>
<h1>Solar panel monitor</h1>
<div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px">${[['Made today', '18.4 kWh'], ['Used today', '11.2 kWh'], ['Sold today', '7.2 kWh']].map(([a, b]) => `<div style="border:1px solid #ddd;border-radius:10px;padding:12px"><div style="font-size:12px">${a}</div><div style="font-size:28px">${b}</div></div>`).join('')}</div>
<h2>Battery</h2>${card(9, 'sol')}
<div style="display:none">Secret maintenance menu</div>
<h2>Roof</h2><roof-state></roof-state></main>${script(`customElements.define('roof-state',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<p>The east side is in shade until ten in the morning.</p>'}})`)}`);

// An article whose body sits in web components, with a chart drawn on a canvas, in
// sections of one size (which Readability alone would pick one of).
const topics = ['clay', 'glaze', 'kiln', 'cooling', 'repair'];
const magazine = page('The potter’s year', `<header><p>Craft Weekly</p></header><main><h1>The potter’s year</h1>${topics.map((t) => `<section class="s-${t}"><h2>On ${t}</h2>${para(t)}${para(`second ${t}`)}</section>`).join('\n')}
<p>The heat needed is <math><mi>q</mi><mo>=</mo><mn>417</mn></math> for every pot in the kiln.</p><story-part></story-part><canvas id="heat" width="400" height="160"></canvas></main>${script(`customElements.define('story-part',class extends HTMLElement{connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<p>The last firing of the year is the slowest one, and the one that every potter in the valley comes to watch together.</p>'}})`)}${DRAW('heat')}${script("for (const m of document.querySelectorAll('math')) { const c = document.createElement('mjx-container'); c.append(document.createElement('mjx-lazy')); m.replaceWith(c); }")}`);

// A discussion laid out with tables in tables, as old sites are: no <main>, no article.
const SAID = ['anna', 'bo', 'cleo', 'dev', 'elif', 'finn', 'gus', 'hana', 'ivo', 'june', 'kai', 'lou'];
const discussion = page('Cold frames', `<table width="100%"><tr><td><b>Allotment board</b></td></tr><tr><td><table class="comment-tree">
${SAID.map((n, i) => `<tr class="comment"><td></td><td><table><tr><td><div><a href="/u/${n}">${n}</a> ${i + 1} May</div><div class="comment"><p>Frame number ${i + 1} is the one ${n} built from old windows, and it kept the seedlings alive through two weeks of frost without any heating.</p><p>The hinge is the weak part: ${n} would use brass the next time, because steel had rusted through by the second spring and the lid fell.</p><p>It stands against a south wall, which ${n} thinks matters more than the glass.</p></div></td></tr></table></td></tr>`).join('\n')}
</table></td></tr></table>`);

// A chart page with more text hidden (in closed panels) than shown.
const explorer = page('Rain by year', `<main><div><h1>Rain by year</h1><p>Rain has become rarer in summer and heavier in autumn since the measurements began.</p>
<svg width="640" height="300" viewBox="0 0 640 300"><path d="M10 250 L200 120 L400 180 L630 40" style="fill:none;stroke:rgb(55,138,221);stroke-width:3px"></path><text x="10" y="290">1900</text></svg>
${['1900', '1950', '2000', '2050'].map((y) => `<div>In the years around ${y} the gauge on the hill was read by hand each morning at seven o'clock, by whoever was up, and the numbers were written in a ledger. Where a page is missing, the neighbouring stations were used, weighted by how far away they are and how high.</div>`).join('')}
<div><svg viewBox="0 0 24 24" width="16" height="16"><path d="M0 24 L12 0 L24 24Z"></path></svg>Sources: hill station, 1900 to 2050</div></div>
<article style="display:none">${['method', 'history', 'licence', 'glossary', 'update'].map((t) => para(`hidden ${t}`) + para(`closed ${t}`)).join('')}</article></main>`);

const G1 = '33333333-aaaa-4bbb-8ccc-000000000001', G2 = '33333333-aaaa-4bbb-8ccc-000000000002';
// The stored program has a stale total. The site replaces its entire card
// on every click. Two turns deliberately have the same labels and title.
const G3 = '33333333-aaaa-4bbb-8ccc-000000000003';
const experiment = gptConversation('Experiment explorer');
const intro = 'Choose the settings below to calculate the total number of agent runs.';
const variants = ['Bash only', 'Typed tools', 'Hybrid setup', 'Dynamic discovery'];
const experimentSource = `<card><title>Experimental design explorer</title>
<text>Harness variants</text>
<checkbox-group>${variants.map((x) => '<checkbox label="' + x + '"/>').join('')}</checkbox-group>
<text>Models</text><radio-group><radio label="1"/><radio label="2"/></radio-group>
<text>Benchmark tasks</text><segmented-control value={50}/>
<text>Repetitions per task</text><text>Total agent runs</text><title>1,350</title>
<text>Experimental configurations</text><title>9</title></card>`;
for (const i of [1, 3]) experiment.mapping[ids[i]].message.content.parts = [intro + '\n\n' + experimentSource + '\n\n' + OUTRO];
const explorerChat = page('Experiment explorer', `<main>${[0, 2].map((i) => `<div data-message-author-role="user" data-message-id="${ids[i]}">${i ? ASK2 : ASK1}</div>
<div data-message-author-role="assistant" data-message-id="${ids[i+1]}"><p>${intro}</p><section id="experiment-${i}"></section><p>${OUTRO}</p></div>`).join('')}</main>` + script(`
for (const i of [0,2]) {
  const selected = [true,true,true,false];
  let models = 1, tasks = 50, repetitions = 3;
  function render() {
    const root = document.createElement('section');
    root.id = 'experiment-' + i;
    root.style.cssText = 'border:1px solid gray;padding:16px';
    function add(tag, text) { const el=document.createElement(tag); el.textContent=text; root.append(el); return el; }
    add('h3','Experimental design explorer'); add('div','Harness variants');
    ${JSON.stringify(variants)}.forEach((x,j) => {
      const b=add('button',x); b.setAttribute('role','checkbox'); b.setAttribute('aria-checked',selected[j]);
      if (j === 0 || j === 3) {
        b.textContent=''; b.setAttribute('aria-label',x);
        const row=add('div',''); row.style.display='flex';
        const caption=document.createElement('span'); caption.textContent=x;
        row.append(b, ' ', caption);
      }
      b.onclick=()=>{selected[j]=!selected[j];render();};
    });
    add('div','Models');
    function radio(group,n,value,select) {
      const label=document.createElement('label');
      label.style.display='flex';
      const b=document.createElement('button');
      b.setAttribute('role','radio'); b.setAttribute('aria-label',n);
      b.setAttribute('aria-checked',value===n);
      b.onclick=()=>select(n);
      const wrap=document.createElement('span');
      wrap.append(b,document.createElement('span'));
      const caption=document.createElement(n===3?'strong':'span');
      caption.textContent=n;
      label.append(wrap,caption);
      group.append(label);
    }
    for (const n of [1,2]) {
      if (n===1) {
        const b=add('button',''); b.setAttribute('aria-label','1');
        b.setAttribute('role','radio'); b.setAttribute('aria-checked',models===n);
        b.onclick=()=>{models=n;render();};
        root.append(' 1 ');
        continue;
      }
      const label = add('label', String(n)), b = document.createElement('input');
      b.type='radio'; b.name='models'+i; b.checked=models===n; label.prepend(b);
      b.onchange=()=>{models=n;render();};
    }
    const extra=add('div',''); extra.style.display='flex';
    for(const n of [3,4]) radio(extra,n,models,v=>{models=v;render();});
    add('div','Benchmark tasks');
    for(const n of [20,50,100,200]) {
      const b=add('button',String(n)); b.setAttribute('aria-pressed',tasks===n);
      b.onclick=()=>{tasks=n;render();};
    }
    add('div','Repetitions per task');
    const reps=add('div',''); reps.style.display='flex';
    for(const n of [1,3,5]) radio(reps,n,repetitions,v=>{repetitions=v;render();});
    add('div','Custom repetitions');
    const range=add('input',''); range.type='range'; range.min=1; range.max=5; range.value=repetitions;
    range.oninput=()=>{repetitions=Number(range.value);render();};
    const configs = selected.filter(Boolean).length * models;
    add('div','Total agent runs'); add('output',String(configs*tasks*repetitions));
    add('div','Experimental configurations'); add('output',String(configs));
    document.getElementById(root.id).replaceWith(root);
  }
  render();
}
`));
exports.routes = {
  'chatgpt.com': [
    { match: new RegExp('^/c/' + G3), body: explorerChat },
    { match: new RegExp('^/backend-api/conversation/' + G3 + '$'), body: experiment },
    { match: new RegExp(`^(?:/g/g-p-demo-project)?/c/${G1}`), body: gptNow },
    { match: new RegExp(`^/c/${G2}`), body: gptRenamed },
    { match: new RegExp(`^/backend-api/conversation/(${G1}|${G2})$`), body: gptConversation('Disk split') },
  ],
  'claude.ai': [
    { match: new RegExp(`^/chat/${CLAUDE}`), body: claudePage },
    { match: new RegExp(`^/api/organizations/[\\w-]+/chat_conversations/${CLAUDE}$`), body: claudeConversation },
  ],
};
exports.sites = Object.fromEntries([['sprout.example', otherChat], ['solar.example', dashboard], ['craft.example', magazine], ['board.example', discussion], ['rain.example', explorer]].map(([h, body]) => [h, { headers: CSP, routes: [{ match: /^\/$/, body }] }]));
const GPT_TEXT = { text: [INTRO, OUTRO, '140', 'Share: 7 (1 to 12)', 'Keep a fifth of every disk empty', CHECKS[2], 'Three checks are still open'], absent: ['327 GB', '60 GiB', 'All checks are done', 'Copy'], once: ['Unused sectors: 0', 'Delta: -2.5 GiB', '247 GB', INTRO, OUTRO, 'Linux side', 'Planned split', 'Keep a fifth', CHECKS[0], 'Three checks are still open'], imgs: 1, ui: 1 };
exports.cases = {
  'live-experiment': { url: 'https://chatgpt.com/c/' + G3, turns: 2, text: ['450', 'Dynamic discovery', 'Benchmark tasks'], absent: ['1,350'] },
  'chatgpt-now': { url: `https://chatgpt.com/g/g-p-demo-project/c/${G1}`, turns: 3, ...GPT_TEXT, text: [...GPT_TEXT.text, 'Windows goes first', 'Showing: Revised', 'Binary units', 'Backups: on', '42 GB'], absent: ['hidden-secret', 'Decimal units', ...GPT_TEXT.absent, 'Thought about the disk'], refresh: true },
  'chatgpt-renamed': { url: `https://chatgpt.com/c/${G2}`, turns: 2, ...GPT_TEXT, absent: [...GPT_TEXT.absent, 'Another chat'] },
  'claude-now': { url: `https://claude.ai/chat/${CLAUDE}`, turns: 1, text: [C1, C2, 'Longest run'], absent: ['one by one'], once: [C1, C2, 'Training map', 'twenty-one kilometres'], imgs: 2, exactImgs: 2 },
  'other-chat': { url: 'https://sprout.example/', turns: 2, text: ['When do I plant the beans', 'After the last frost', 'Two weeks later', '100 GiB', '(1 to 12)'], absent: ['Regenerate', 'Pricing'], once: ['After the last frost', 'Linux side'], imgs: 2, ui: 1 },
  dashboard: { url: 'https://solar.example/', turns: 0, text: ['18.4 kWh', 'Sold today', '180 GiB', '(1 to 12)', 'The east side is in shade'], absent: ['Sign out of monitor', 'Secret maintenance'], once: ['18.4 kWh', 'The east side is in shade'], imgs: 1, ui: 2 },
  magazine: { url: 'https://craft.example/', turns: 0, text: [...topics.map((t) => `The ${t} chapter`), 'The last firing of the year'], once: ['The clay chapter', 'The last firing', '417'], imgs: 1 },
  discussion: { url: 'https://board.example/', turns: 0, text: SAID.flatMap((n, i) => [`${n} ${i + 1} May`, `Frame number ${i + 1} is the one ${n}`]), once: ['Frame number 3 is', 'cleo would use brass'] },
  explorer: { url: 'https://rain.example/', turns: 0, text: ['heavier in autumn', 'In the years around 1950', 'Sources: hill station'], absent: ['The hidden method'], once: ['In the years around 2000'], imgs: 1 },
};
// What's wrong with what the reader shows (nothing, with luck). text: its words; n: counts.
exports.problems = (name, text, n) => {
  const c = exports.cases[name];
  if (!c) return [];
  const t = text.replace(/\s+/g, ' '), has = (x) => t.split(x).length - 1;
  return [
    ...(c.text || []).filter((x) => !has(x)).map((x) => `missing: ${x}`),
    ...(c.absent || []).filter(has).map((x) => `should not be there: ${x}`),
    ...(c.once || []).filter((x) => has(x) !== 1).map((x) => `${has(x)} times: ${x}`),
    ...(c.exactImgs && n.imgs !== c.exactImgs ? [`expected exactly ${c.exactImgs} pictures, got ${n.imgs}`] : []),
    ...((n.imgs || 0) < (c.imgs || 0) ? [`${n.imgs} of ${c.imgs} pictures`] : []),
    ...((n.ui || 0) < (c.ui || 0) ? [`${n.ui} of ${c.ui} cards`] : []),
  ];
};
