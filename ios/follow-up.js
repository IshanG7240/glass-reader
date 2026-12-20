  // The reader lives in an iframe. Only this adapter touches the host composer.
  // Never call an account API, replay a submission or persist an unsent prompt.
  function followUp(D) {
    const sites = {
      ChatGPT: {
        host: /^(chatgpt\.com|chat\.openai\.com)$/, path: /\/c\/[\w-]+\/?$/,
        editor: '#prompt-textarea, [data-testid="prompt-textarea"], [data-testid="composer-input"], textarea[name="prompt-textarea"]',
        send: 'button[data-testid="send-button"], button[aria-label="Send prompt" i], button[aria-label="Send message" i], button[aria-label="Send" i], button[data-testid="composer-submit-button"]',
      },
      Claude: {
        host: /^claude\.ai$/, path: /^\/chat\/[\w-]+\/?$/,
        editor: '[data-testid="chat-input"][contenteditable="true"], div.ProseMirror[contenteditable="true"]',
        send: 'button[data-testid="send-button"], button[aria-label="Send message" i], button[aria-label="Send Message to Claude" i]',
      },
      Gemini: {
        host: /^gemini\.google\.com$/, path: /\/(app|gem\/[^/]+)\/[\w-]+\/?$/,
        editor: 'rich-textarea [contenteditable="true"]',
        send: 'button.send-button, button[aria-label="Send message" i]',
      },
    };
    const ask = D.createElement('button');
    ask.id = 'v-ask';
    ask.textContent = 'Ask';
    ask.setAttribute('aria-keyshortcuts', '/');
    ask.hidden = true;
    ask.setAttribute('aria-expanded', 'false');
    ask.setAttribute('aria-controls', 'follow-up');
    D.querySelector('#hud').prepend(ask);
    const panel = D.createElement('section');
    panel.id = 'follow-up';
    panel.hidden = true;
    panel.innerHTML = '<header><label for="next-prompt"></label><button type="button" aria-label="Close composer">×</button></header>' +
      '<textarea id="next-prompt" rows="2" placeholder="Ask a follow-up…" autocomplete="off"></textarea>' +
      '<footer><span role="status"></span><button type="button" id="send-prompt">Send ↑</button></footer>';
    D.body.append(panel);
    const input = panel.querySelector('textarea'), send = panel.querySelector('#send-prompt');
    const status = panel.querySelector('[role=status]');
    const hint = 'Enter to send · Shift + Enter for a new line';
    let file, site, sending = false;
    const stage = D.querySelector('#stage');
    stage.tabIndex = -1;
    const toggle = (open) => {
      panel.hidden = !open;
      ask.setAttribute('aria-expanded', String(open));
      if (open) input.focus(); else stage.focus({ preventScroll: true });
    };
    ask.onclick = () => toggle(panel.hidden);
    panel.querySelector('header button').onclick = () => toggle(false);
    const ready = () => { send.disabled = sending || !input.value.trim(); };
    input.oninput = () => {
      status.textContent = hint;
      input.style.height = 'auto';
      input.style.height = input.scrollHeight + 'px';
      ready();
    };
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (n) => n.getClientRects().length && getComputedStyle(n).visibility === 'visible' && !n.closest('[inert], [aria-hidden=true], [role=dialog]');
    const one = (selector, root = document) => {
      const matches = [...root.querySelectorAll(selector)].filter(visible);
      return matches.length === 1 ? matches[0] : null;
    };
    // A project can mount a rich editor inside a composer wrapper alongside
    // a hidden textarea. Avoid matching search, prompt edits or embedded tools.
    const composer = '#composer-background, #composer-footer-actions, #thread-bottom, [data-type="unified-composer"], [data-testid="composer"], [data-testid="composer-container"], [data-composer]';
    const findEditor = () => {
      if (site !== sites.ChatGPT) return one(site.editor);
      const candidates = [...document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"])')].filter((n) => {
        if (!visible(n) || n.closest('nav, aside, [role="search"], [data-message-author-role], [data-virtualized-turn], [data-message-id], [data-turn-id]')) return false;
        if (n.localName !== 'textarea' && (!n.isContentEditable || n.parentElement?.isContentEditable)) return false;
        const rect = n.getBoundingClientRect();
        return rect.width > 2 && rect.height > 2 && getComputedStyle(n).opacity !== '0';
      });
      const ranked = candidates.map((el) => {
        const form = el.closest('form');
        const label = ['aria-label', 'placeholder', 'data-placeholder'].map((a) => el.getAttribute(a)).join(' ');
        const scoped = el.closest(composer) || form?.querySelector('button[data-testid="send-button"], button[aria-label="Send prompt" i]');
        const score = el.closest(site.editor) ? 4 : scoped ? 3 :
          /ask (anything|chatgpt)|message chatgpt/i.test(label) ? 2 :
          el.matches('.ProseMirror, [data-lexical-editor], [role="textbox"][aria-multiline="true"]') &&
          (form || el.closest('footer, [role=group]')) ? 1 : 0;
        return { el, score };
      });
      const best = Math.max(0, ...ranked.map((x) => x.score));
      const top = ranked.filter((x) => x.score === best && best);
      if (top.length > 1) throw Error('Multiple chat inputs found. Close any extra composer and try again.');
      return top[0]?.el;
    };
    const value = (el) => (el.localName === 'textarea' ? el.value : el.innerText).replace(/\r\n?/g, '\n').trim();
    const writing = () => document.querySelector(WRITING);
    async function submit(event) {
      if (!event.isTrusted || sending || send.disabled || panel.hidden || !site) return;
      const current = file, text = input.value.trim();
      const active = () => overlayOpen() && current === file && current.url === location.href;
      const check = () => {
        if (!active()) throw Error('The conversation changed. Refresh before sending.');
        if (busy || writing()) throw Error('Wait for the current reply to finish.');
      };
      sending = input.readOnly = true;
      ready();
      status.textContent = 'Sending…';
      let clicked = false;
      try {
        check();
        let el = findEditor();
        for (let i = 0; i < 15 && !el; i++) {
          await wait(100);
          check();
          if (panel.hidden) return;
          el = findEditor();
        }
        if (!el) throw Error('Couldn’t locate the ' + file.chat + ' composer. Your prompt is still here.');
        if (el.disabled || el.readOnly || el.getAttribute('aria-disabled') === 'true') throw Error('The chat input is disabled. Try again when it’s ready.');
        const root = el.closest('form') || (site === sites.ChatGPT && el.closest(composer)) || document;
        if (value(el) || el.querySelector('img, [contenteditable=false]')) throw Error('There’s already a draft in the chat. Your follow-up is saved here.');
        if ([...root.querySelectorAll('input[type=file]')].some((n) => n.files.length) ||
            root.querySelector('[data-testid*="remove-file"], [data-testid*="remove-attachment"], button[aria-label^="Remove attachment" i]')) {
          throw Error('Remove pending attachments in the chat first.');
        }
        el.focus({ preventScroll: true });
        if (el.localName === 'textarea') {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, text);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          // Use native editing so ProseMirror and Quill update their internal state.
          const range = document.createRange();
          range.selectNodeContents(el.querySelector('p') || el);
          range.collapse(true);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand('insertText', false, text);
        }
        for (let i = 0; i < 24; i++) {
          await wait(80);
          check();
          if (panel.hidden || findEditor() !== el || value(el) !== text) break;
          const button = one(site.send, root);
          if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') continue;
          clicked = true;
          button.click();
          break;
        }
        if (!clicked) throw Error('Couldn’t send. Check the draft in the chat before retrying.');
        for (let i = 0; i < 50 && active(); i++) {
          await wait(100);
          if (!active()) return;
          if (!writing() && (!el.isConnected || value(el))) continue;
          input.value = '';
          input.style.height = '';
          status.textContent = hint;
          toggle(false);
          emit('toast', 'Prompt submitted · checking for the reply');
          watchWriting();
          return;
        }
        throw Error('Send unconfirmed. Check the conversation before retrying.');
      } catch (err) {
        if (current === file) status.textContent = err.message;
      } finally {
        sending = input.readOnly = false;
        ready();
        if (active() && !panel.hidden) input.focus();
      }
    }
    send.onclick = submit;
    panel.onkeydown = (e) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      toggle(false);
    };
    input.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) { e.preventDefault(); submit(e); }
    };
    return (f) => {
      const target = sites[f.chat];
      site = target && target.host.test(location.hostname) && target.path.test(location.pathname) &&
        f.url === location.href && !location.pathname.includes('/share/') ? target : null;
      if (!site || file?.url !== f.url) {
        input.value = '';
        panel.hidden = true;
        ask.setAttribute('aria-expanded', 'false');
        status.textContent = hint;
      }
      file = f;
      ask.hidden = !site;
      if (site) {
        panel.querySelector('label').textContent = 'Ask ' + f.chat + ' in this conversation';
        ask.title = 'Ask ' + f.chat + ' (/)';
      }
      ready();
    };
  }
