(() => {
  const script = document.currentScript;
  const id = script?.dataset.widgetId;
  if (!id || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return;
  const endpoint = new URL(`/api/channels/website/${id}`, script.src);
  const sessionKey = `bisup-chat:${id}`;
  let session = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  try {
    const stored = localStorage.getItem(sessionKey);
    if (stored && /^[a-f0-9]{64}$/.test(stored)) session = stored;
    else localStorage.setItem(sessionKey, session);
  } catch {
    // In-memory session for browsers that block local storage.
  }

  function mount() {
    if (document.getElementById(sessionKey)) return;
    const host = document.createElement('div');
    host.id = sessionKey;
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; --indigo: #5249d6; --orange: #ff5400; --border: #e2def0;
          color: #211937; font: 14px system-ui, sans-serif; }
        * { box-sizing: border-box; }
        button, textarea { font: inherit; }
        button { cursor: pointer; }
        [hidden] { display: none !important; }
        :focus-visible { outline: 2px solid var(--indigo); outline-offset: 3px; }
        .launcher { position: fixed; z-index: 2147483000; right: 1rem; bottom: 1rem;
          display: flex; align-items: center; gap: .55rem;
          padding: .625rem 1rem .625rem .625rem; border: 0; border-radius: 2rem;
          background: var(--indigo); color: white; font-weight: 650; box-shadow: 0 4px 16px #2410542b; }
        .launcher img { display: block; border-radius: 50%; }
        section { position: fixed; z-index: 2147483001; right: 1rem; bottom: 4.6rem;
          display: grid; grid-template-rows: auto minmax(0, 1fr) auto; background: white;
          border: 1px solid var(--border); border-top: 3px solid var(--orange);
          border-radius: 1rem; overflow: hidden; width: min(24rem, calc(100vw - 2rem));
          height: min(31rem, calc(100dvh - 6rem)); box-shadow: 0 12px 35px #24105424; }
        header, form { padding: .8rem .95rem; }
        header { display: flex; align-items: center; justify-content: space-between; background: #f3f0ff; color: #310491; }
        header button { border: 0; background: transparent; color: inherit; font-size: 1.4rem; }
        .messages { overflow: auto; padding: .9rem; }
        .bubble { padding: .65rem .8rem; border-radius: .8rem; width: fit-content; max-width: 90%; margin: .4rem 0;
          background: #f3f0ff; white-space: pre-wrap; overflow-wrap: anywhere; }
        .visitor { margin-left: auto; color: white; background: var(--indigo); }
        form { border-top: 1px solid var(--border); display: grid; grid-template-columns: 1fr auto; gap: .5rem; align-items: end; }
        textarea { resize: vertical; width: 100%; max-height: 6rem; padding: .55rem;
          border: 1px solid #9d94b4; border-radius: .55rem; background: white; color: inherit; }
        form button { border: 0; border-radius: .55rem; padding: .65rem .8rem; background: var(--indigo); color: white; }
        .status { grid-column: 1 / -1; color: #574e6a; min-height: 1em; margin: 0; font-size: .82rem; }
      </style>
      <button class="launcher" type="button" aria-controls="bisup-widget-panel" aria-expanded="false">
        <img alt="" width="24" height="24">Chat
      </button>
      <section id="bisup-widget-panel" aria-labelledby="bisup-widget-title" hidden>
        <header><strong id="bisup-widget-title">Chat with us</strong><button type="button" aria-label="Close chat">×</button></header>
        <div class="messages" role="log" aria-live="polite" aria-label="Chat messages"></div>
        <form>
          <textarea aria-label="Message" placeholder="Write a message…" rows="2" maxlength="4096" required></textarea>
          <button type="submit">Send</button>
          <p class="status" role="status"></p>
        </form>
      </section>`;

    const launcher = root.querySelector('.launcher');
    const mark = launcher.querySelector('img');
    mark.addEventListener('error', () => { mark.hidden = true; }, { once: true });
    mark.src = new URL('/brand/bisup-mark.png', script.src).href;
    const panel = root.querySelector('section');
    const title = root.querySelector('strong');
    const list = root.querySelector('.messages');
    const form = root.querySelector('form');
    const input = root.querySelector('textarea');
    const send = form.querySelector('button');
    const status = root.querySelector('.status');
    let timer;
    let fetching = false;
    let sending = false;
    let previousIds = '';
    let pending;

    async function request(action, values = {}) {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, session, ...values }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error('Chat could not connect.');
      return response.json();
    }

    async function refresh() {
      if (fetching || panel.hidden || document.hidden) return;
      fetching = true;
      try {
        const { title: name, messages } = await request('history');
        title.textContent = name;
        if (status.textContent === 'Reconnecting…') status.textContent = '';
        const ids = messages.map((message) => message.id).join(',');
        if (ids === previousIds) return;
        previousIds = ids;
        const scrollToEnd =
          list.scrollHeight - list.scrollTop - list.clientHeight <= 48;
        const bubbles = messages.map((message) => {
          const bubble = document.createElement('p');
          bubble.className =
            message.sender_type === 'customer' ? 'bubble visitor' : 'bubble';
          bubble.textContent = message.content_text;
          return bubble;
        });
        list.replaceChildren(...bubbles);
        if (scrollToEnd) list.scrollTop = list.scrollHeight;
      } catch {
        if (!sending && !status.textContent)
          status.textContent = 'Reconnecting…';
      } finally {
        fetching = false;
      }
    }

    function toggle(open) {
      panel.hidden = !open;
      launcher.setAttribute('aria-expanded', String(open));
      if (open) {
        input.focus();
        void refresh();
        timer = setInterval(refresh, 5000);
      } else {
        clearInterval(timer);
        launcher.focus();
      }
    }
    launcher.addEventListener('click', () => toggle(panel.hidden));
    root
      .querySelector('header button')
      .addEventListener('click', () => toggle(false));
    root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !panel.hidden) toggle(false);
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text || sending) return;
      if (!pending || pending.text !== text)
        pending = { id: crypto.randomUUID(), text };
      sending = true;
      send.disabled = true;
      input.readOnly = true;
      status.textContent = 'Sending…';
      try {
        await request('send', pending);
        pending = undefined;
        input.value = '';
        status.textContent = 'Sent.';
        void refresh();
      } catch {
        status.textContent =
          'Message could not be confirmed. Try sending it again.';
      } finally {
        sending = false;
        send.disabled = false;
        input.readOnly = false;
        if (
          !panel.hidden &&
          (document.activeElement === document.body ||
            root.activeElement === send)
        ) {
          input.focus();
        }
      }
    });
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
