  // Per-tab application state. The document stores a sanitized fallback. Native
  // controls, listeners and references to the host only live in this registry.
  function liveWidgets(D) {
    const stage = D.querySelector('#stage');
    const SLOT = '[data-widget]';
    const MESSAGE = '[data-message-author-role="assistant"],[data-markdown-text-style="assistant-message"],[data-chatgpt-selection-message-id],[data-dil-source-message-id],[data-is-streaming],.font-claude-response,model-response';
    const CONTROL = 'input[type=checkbox],input[type=radio],input[type=range],[role=checkbox],[role=radio],[role=switch],[role=tab],button[aria-pressed],button[aria-selected],button[data-state=on],button[data-state=off],button[data-state=checked],button[data-state=unchecked]';
    const SKIP = 'a, [contenteditable=true], [role=dialog], nav, [data-message-author-role=user], [data-user-message-bubble], [data-turn-activity-window], [hidden], [inert]';
    const normalize = (s) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const records = new Map(), originals = new WeakMap(), links = new WeakMap();
    let file, frameId = 0, retry = 0, scan = false;
    const active = () => file && overlayOpen() && file.url === location.href && W.__gr?.st.file === file;
    const visible = (e) => e.isConnected && e.getClientRects().length && getComputedStyle(e).visibility === 'visible';
    const ID = ['data-message-id', 'data-chatgpt-selection-message-id', 'data-dil-source-message-id'];
    const messageSelector = ID.map((key) => '[' + key + ']').join(',');
    function sameMessage(node, ids) {
      const owner = node.closest(messageSelector);
      return !owner || !ids.length || ID.some((key) => ids.includes(owner.getAttribute(key)));
    }
    function anchors(slot) {
      const words = [];
      const walker = D.createTreeWalker(slot, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n && words.length < 12; n = walker.nextNode()) {
        const t = normalize(n.nodeValue);
        if (t.length >= 4 && /\p{L}/u.test(t) && !words.includes(t)) words.push(t);
      }
      const block = slot.closest('[data-b], [data-c]');
      const st = W.__gr.st;
      const chunk = block?.dataset.c ?? st.chunk;
      let i = block?.hasAttribute('data-b') ? +block.dataset.b : st.chunks[chunk]?.block;
      while (i >= 0 && !st.doc.blocks[i]?.anchor?.startsWith('gr-turn-')) i--;
      const turn = Number(st.doc.blocks[i]?.anchor?.slice(8)) - 1;
      return { words, ids: file.turnIds?.[turn]?.filter(Boolean) || [] };
    }
    function locate({ words, ids }) {
      if (words.length < 2) return null;
      const matches = new Set();
      const selectors = ids.flatMap((id) => ID
        .map((key) => '[' + key + '="' + CSS.escape(id) + '"]'));
      const exact = selectors.length ? [...document.querySelectorAll(selectors.join(','))].filter((el) => !el.closest(SKIP)) : [];
      const scopes = exact.length ? exact : [...document.querySelectorAll(MESSAGE)];
      const seen = new Set();
      for (const message of scopes) {
        if (message.closest(SKIP)) continue;
        // Don't attach a virtualized message's controls to another answer.
        if (!sameMessage(message, ids)) continue;
        for (const control of message.querySelectorAll(CONTROL)) {
          if (control.closest(SKIP) || !sameMessage(control, ids)) continue;
          for (let n = control.parentElement; n && message.contains(n); n = n.parentElement) {
            if (seen.has(n)) break;
            seen.add(n);
            const text = normalize(n.textContent);
            if (!text.includes(words[0]) || words.filter((w) => text.includes(w)).length < Math.max(2, Math.ceil(words.length * 0.5))) continue;
            // Don't copy an entire answer when a heading is outside a card.
            if (n === message && (n.childElementCount > 1 || n.querySelector('pre, article'))) break;
            if (visible(n)) matches.add(n);
            break;
          }
        }
      }
      // Prefer the smallest enclosing card, never guess between siblings.
      const unique = [...matches].filter((n) => ![...matches].some((x) => x !== n && n.contains(x)));
      return unique.length === 1 ? unique[0] : null;
    }

    // Copy presentation using an allowlist. No original HTML, scripts, form
    // submissions, navigation or general action buttons cross into the reader.
    function view(source) {
      const fragment = D.createDocumentFragment();
      let count = 0;
      const copy = (node, parent) => {
        if (++count > 1200) throw Error('Large widget');
        if (node.nodeType === 3) { parent.append(node.nodeValue); return; }
        if (node.nodeType !== 1 || node.matches('script,style,template,noscript,nav,[hidden],[aria-hidden=true]')) return;
        const cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        if (node.matches(CONTROL)) {
          const native = node.localName === 'input';
          const range = native && node.type === 'range';
          const out = D.createElement(range ? 'input' : 'button');
          const label = node.getAttribute('aria-label') || node.labels?.[0]?.textContent || node.textContent.trim();
          if (label) out.setAttribute('aria-label', label.trim());
          if (range) {
            out.type = 'range';
            for (const k of ['min','max','step','value']) out.setAttribute(k, node[k]);
          } else {
            out.type = 'button';
            const role = node.getAttribute('role') || node.type;
            const checked = native ? node.checked : /^(checked|on)$/.test(node.dataset.state) || ['aria-checked','aria-selected','aria-pressed'].some((k) => node.getAttribute(k) === 'true');
            out.setAttribute('aria-pressed', String(checked));
            out.dataset.kind = /^(radio|checkbox|switch)$/.test(role) ? role : 'choice';
            if (!native) out.textContent = node.textContent.trim() || label;
          }
          out.disabled = node.matches(':disabled,[aria-disabled=true]') || !!node.closest(SKIP) ||
            (node.localName === 'button' && node.form && node.type === 'submit');
          links.set(out, node);
          parent.append(out);
          if (range) {
            const current = D.createElement('span');
            current.className = 'lw-current';
            current.textContent = node.getAttribute('aria-valuetext') || node.value;
            parent.append(current);
          }
          return;
        }
        // Unknown actions remain inert. Never hide a missing group of choices.
        if (node.matches('input, textarea, select, button, [role=button]')) {
          if (node.matches('button, [role=button]') && node.textContent.trim()) {
            const note = D.createElement('span');
            note.className = 'lw-inert';
            note.textContent = node.textContent.trim();
            note.title = 'Available in the original chat';
            parent.append(note);
          }
          return;
        }
        if (node.matches('img, canvas, iframe, video, svg')) {
          if (node.getBoundingClientRect().width > 48) throw Error('Use visual snapshot');
          return;
        }
        // With a native label, make its text part of the same click target.
        if (node.localName === 'label' && node.control?.matches('input[type=checkbox],input[type=radio]') &&
            node.contains(node.control) && !node.querySelector('a,button,select,textarea')) {
          const control = node.control;
          if (control.matches('[hidden], [aria-hidden=true]')) return;
          const before = parent.lastChild;
          copy(control, parent);
          if (parent.lastChild !== before) parent.lastChild.textContent = node.textContent.trim();
          return;
        }
        const tag = /^(p|strong|b|em|small|hr|span|output|sub|sup|code)$/.test(node.localName) ? node.localName : 'div';
        const el = D.createElement(tag);
        if (/^h[1-6]$/.test(node.localName) || parseInt(cs.fontWeight) >= 600) el.classList.add('lw-bold');
        if (node.localName === 'label' || cs.display.includes('flex') && cs.flexDirection === 'row') el.classList.add('lw-row');
        if (cs.display.includes('grid')) el.classList.add('lw-grid');
        for (const child of node.childNodes) copy(child, el);
        if (el.textContent.trim() || el.childElementCount || tag === 'hr') parent.append(el);
      };
      for (const child of source.childNodes) copy(child, fragment);
      // A radio icon can sit several wrappers below its visible label. Walk
      // through single-control wrappers, stopping at the first real sibling.
      const caption = (node) => node.textContent.replace(/[\u200b\ufeff]/g, '').trim().replace(/\s+/g, ' ');
      const boundary = 'button,input,output,hr,.lw-current,.lw-inert';
      function adjacent(node, direction) {
        for (let peer = node[direction]; peer; peer = peer[direction]) {
          if (peer.matches?.(boundary) || peer.querySelector?.(boundary) || caption(peer)) return peer;
        }
        return null;
      }
      for (const button of fragment.querySelectorAll('button[data-kind]:not([data-kind=choice])')) {
        const name = caption(button);
        if (!name) continue;
        for (let node = button; node !== fragment; node = node.parentNode) {
          const next = adjacent(node, 'nextSibling');
          if (next) {
            if (caption(next) === name && !next.matches?.(boundary) && !next.querySelector?.(boundary)) next.remove();
            break;
          }
          if (adjacent(node, 'previousSibling')) break;
        }
      }
      // Flex columns would stretch each radio/segment to an entire row.
      // Group consecutive peers without moving the section headings.
      for (const container of [fragment, ...fragment.querySelectorAll('div')]) {
        let group, kind;
        for (const child of [...container.childNodes]) {
          if (child.nodeType === 3 && !child.textContent.trim()) continue;
          const key = child.dataset?.kind;
          if (!key) { group = null; continue; }
          if (!group || key !== kind) {
            kind = key;
            group = D.createElement('div');
            group.className = key === 'checkbox' ? 'lw-list' : 'lw-row';
            container.insertBefore(group, child);
          }
          group.append(child);
        }
      }
      return fragment;
    }

    // Reuse focused controls during updates, even when the site remounts them.
    function patch(parent, next) {
      const old = [...parent.childNodes], fresh = [...next.childNodes];
      fresh.forEach((node, i) => {
        const before = old[i];
        if (!before) parent.append(node);
        else if (node.nodeName !== before.nodeName) before.replaceWith(node);
        else if (node.nodeType === 3) {
          if (before.nodeValue !== node.nodeValue) before.nodeValue = node.nodeValue;
        } else {
          for (const a of [...before.attributes]) if (!node.hasAttribute(a.name)) before.removeAttribute(a.name);
          for (const a of node.attributes) if (before.getAttribute(a.name) !== a.value) before.setAttribute(a.name, a.value);
          if (links.has(node)) links.set(before, links.get(node)); else links.delete(before);
          if (node.type === 'range' && before.value !== node.value) before.value = node.value;
          patch(before, node);
        }
      });
      for (let i = fresh.length; i < old.length; i++) old[i].remove();
    }
    function update(record) {
      const { slot } = record;
      const root = record.root;
      let next;
      if (active() && root && visible(root) && sameMessage(root, originals.get(slot).ids)) {
        try { next = view(root); } catch { /* keep a readable snapshot */ }
      }
      if (!next?.querySelector('button,input')) {
        updateOffline(slot);
        return;
      }
      if (slot.dataset.widget !== 'live') slot.dataset.widget = 'live';
      patch(slot, next);
    }
    function schedule() {
      if (!frameId && file) frameId = requestAnimationFrame(flush);
    }
    function flush() {
      frameId = 0;
      if (!active()) return stop();
      if (scan) {
        scan = false;
        for (const [slot, r] of records) if (!stage.contains(slot)) { r.observer.disconnect(); records.delete(slot); }
        for (const slot of stage.querySelectorAll(SLOT)) {
          if (records.has(slot)) continue;
          if (!originals.has(slot)) originals.set(slot, anchors(slot));
          const r = { slot, root: null, dirty: true };
          r.observer = new MutationObserver(() => { r.dirty = true; schedule(); });
          records.set(slot, r);
        }
      }
      for (const r of records.values()) {
        if (!r.root?.isConnected) {
          r.observer.disconnect();
          r.root = locate(originals.get(r.slot));
          if (r.root) r.observer.observe(r.root, { attributes: true, childList: true, characterData: true, subtree: true });
          r.dirty = true;
        }
        if (r.dirty) { r.dirty = false; update(r); }
      }
    }
    const reader = new MutationObserver((events) => {
      if (events.some((e) => !e.target.closest?.(SLOT) &&
          [...e.addedNodes, ...e.removedNodes].some((n) => n.matches?.(SLOT) || n.querySelector?.(SLOT)))) {
        scan = true;
        schedule();
      }
    });
    const host = new MutationObserver(() => {
      if (!active()) return stop();
      for (const r of records.values()) {
        if (r.root && !sameMessage(r.root, originals.get(r.slot).ids)) {
          r.root = null;
          schedule();
        }
        if (r.root && !r.root.isConnected) return schedule();
        // Don't scan the whole conversation on each token while a card is
        // virtualized. A single delayed check handles newly mounted messages.
        if (!r.root && !retry) retry = setTimeout(() => { retry = 0; schedule(); }, 200);
      }
    });
    function changed(e) {
      for (const r of records.values()) if (r.root?.contains(e.target)) { r.dirty = true; schedule(); }
    }
    function interact(e) {
      const el = e.target.closest('button,input'), root = el && records.get(el.closest(SLOT))?.root;
      const target = links.get(el);
      if (!e.isTrusted || !target || el.disabled || !root || !active() || !root.contains(target) || !root.isConnected ||
          !sameMessage(target, originals.get(el.closest(SLOT)).ids) || target.closest(SKIP) || !visible(root) || (target.localName === 'button' && target.form && target.type === 'submit') ||
          !target.matches(CONTROL) || target.matches(':disabled,[aria-disabled=true]')) return;
      if (el.type === 'range' && e.type === 'input') {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(target, el.value);
        target.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (el.type === 'button' && e.type === 'click') target.click();
      else return;
      changed({ target });
    }
    function stop() {
      clearTimeout(retry);
      retry = 0;
      cancelAnimationFrame(frameId);
      frameId = 0;
      host.disconnect();
      reader.disconnect();
      for (const r of records.values()) { r.observer.disconnect(); updateOffline(r.slot); }
      records.clear();
      document.removeEventListener('input', changed, true);
      document.removeEventListener('change', changed, true);
      file = null;
    }
    function updateOffline(slot) {
      slot.dataset.widget = 'snapshot';
      slot.querySelectorAll('input,button').forEach((el) => { el.disabled = true; links.delete(el); });
    }
    function start(f) {
      stop();
      if (!f?.chat || !overlayOpen() || f.url !== location.href || location.pathname.includes('/share/')) return;
      if (!W.__gr.st.doc.blocks.some((b) => b.type === 'ui' && b.html.includes('data-widget='))) return;
      file = f;
      reader.observe(stage, { childList: true, subtree: true });
      host.observe(document.body, { childList: true, subtree: true, attributeFilter: ID });
      document.addEventListener('input', changed, true);
      document.addEventListener('change', changed, true);
      scan = true;
      flush();
    }
    stage.addEventListener('click', interact);
    stage.addEventListener('input', interact);
    return { start, stop };
  }
