// Office work only: the AI API key is entered here, on this PC. It goes only to this runner (127.0.0.1), which checks it with
// the provider and keeps it sealed on this PC. The one-time token comes in the address fragment, which browsers never send.
(() => {
  const token = location.hash.slice(1);
  const $ = (id) => document.getElementById(id);
  const form = $('key-form');
  const status = $('status');
  const retryRow = $('retry-row');
  const provider = $('provider');
  const show = (text, failed) => {
    status.textContent = text;
    status.className = failed ? 'bad' : 'muted';
  };
  provider.addEventListener('change', () => {
    $('base-url-row').hidden = provider.value !== 'openai-compatible';
  });
  $('retry').addEventListener('click', () => {
    retryRow.hidden = true;
    form.hidden = false;
    show('', false);
    $('key').focus();
  });
  async function call(path, body) {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return res.json();
  }
  async function waitForConnection() {
    for (let i = 0; i < 60; i++) {
      const s = await call('/api/office/state').catch(() => null);
      if (s?.connected && s.keyStored) {
        show(
          `${s.pc} is connected for office work only. Go back to the browser tab with Guildwise: Meet your office agent.`,
          false,
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    show('This PC did not connect.', true);
    retryRow.hidden = false;
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = $('key').value;
    $('key').value = '';
    form.hidden = true;
    show('Checking your key…', false);
    let r;
    try {
      r = await call('/api/office/key', {
        provider: provider.value,
        key,
        baseUrl: $('base-url').value || undefined,
      });
    } catch {
      r = { state: 'failed', message: 'This PC did not connect.' };
    }
    if (r.state === 'ok') {
      show('Key accepted. Connecting…', false);
      await waitForConnection();
      return;
    }
    show(r.message || r.error || 'Something went wrong.', true);
    retryRow.hidden = false;
  });
  if (!token) show('Open this page from the link setup opened.', true);
})();
