// Approvals on this computer (easy-runner-setup): the page script. No framework, no inline script, no HTML parsing: every
// string from the runner (organization, helper and repository names, held summaries and details) is set as text [S2].
// The browser key is a non-extractable ECDSA P-256 key in IndexedDB; the session token lives only in this script's
// memory and is never stored [B1].

(() => {
  const S = {
    token: null,
    key: null,
    hello: null,
    state: null,
    dialogOpen: false,
    timer: null,
    pairTimer: null,
    // true while signed in with the approval passkey (an approval then needs a touch of its own)
    passkeySession: false,
  };

  // ------------------------------------------------------------ DOM (text only)
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = String(v);
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'checked' || k === 'disabled') e[k] = true;
      else e.setAttribute(k, String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      e.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
    }
    return e;
  }
  const when = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
  };
  const badge = (text, tone) => h('span', { class: `badge ${tone || ''}`, text });
  const row = (label, ...value) =>
    h(
      'div',
      { class: 'row' },
      h('span', { class: 'label', text: label }),
      h('span', { class: 'value' }, ...value),
    );

  // A Copy button that copies exactly `text`.
  function copyButton(text) {
    const copy = h('button', { class: 'btn small', type: 'button', text: 'Copy' });
    copy.addEventListener('click', () => {
      const done = () => {
        copy.textContent = 'Copied';
        setTimeout(() => {
          copy.textContent = 'Copy';
        }, 1500);
      };
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => {});
    });
    return copy;
  }
  function commandBox(command) {
    return h('div', { class: 'cmd' }, h('code', { text: command }), copyButton(command));
  }

  // ------------------------------------------------------------ header
  function headerText(info) {
    return `Approvals on this computer · instance ${info.instance} · ${info.serverHost}`;
  }
  function renderHeader(info) {
    const where = document.getElementById('where');
    if (where) where.textContent = headerText(info);
    const top = document.getElementById('top');
    if (top) top.classList.toggle('warn', !!info.warn);
    document.title = `Approvals · ${info.instance}`;
  }

  // ------------------------------------------------------------ runner calls
  async function api(method, path, body) {
    const headers = {};
    if (S.token) headers.Authorization = `Bearer ${S.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
    });
    let data = null;
    try {
      data = await r.json();
    } catch {
      data = null;
    }
    return { status: r.status, data: data || {} };
  }

  // ------------------------------------------------------------ the browser key (IndexedDB, not extractable)
  function db() {
    return new Promise((resolve, reject) => {
      const q = indexedDB.open('gw-approvals', 1);
      q.onupgradeneeded = () => q.result.createObjectStore('keys');
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
  }
  async function idb(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction('keys', mode);
      const q = fn(tx.objectStore('keys'));
      tx.oncomplete = () => resolve(q.result);
      tx.onerror = () => reject(tx.error);
    });
  }
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

  async function loadKey() {
    try {
      return (await idb('readonly', (s) => s.get('device'))) || null;
    } catch {
      return null;
    }
  }
  async function makeKey() {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const spki = await crypto.subtle.exportKey('spki', kp.publicKey);
    const rec = {
      privateKey: kp.privateKey,
      spki: b64(spki),
      keyHash: hex(await crypto.subtle.digest('SHA-256', spki)),
    };
    await idb('readwrite', (s) => s.put(rec, 'device'));
    return rec;
  }

  /** A fresh challenge, signed with the browser key, gives a session (memory only). */
  async function signIn() {
    // a passkey session needs a touch to start again: never silently
    if (S.passkeySession || !S.key) return false;
    const ch = await api('GET', '/api/challenge');
    if (ch.status !== 200 || !S.hello) return false;
    const text = `gw-approvals|${S.hello.instance}|${S.hello.port}|${ch.data.nonce}`;
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      S.key.privateKey,
      new TextEncoder().encode(text),
    );
    const r = await api('POST', '/api/session', {
      keyHash: S.key.keyHash,
      nonce: ch.data.nonce,
      sig: b64(sig),
    });
    if (r.status !== 200) return false;
    S.token = r.data.token;
    return true;
  }

  // ------------------------------------------------------------ the approval passkey (WebAuthn, on localhost only)
  const toBuf = (t) => {
    const n = t.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(n + '='.repeat((4 - (n.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
  };
  const toB64u = (buf) =>
    btoa(String.fromCharCode(...new Uint8Array(buf)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  const passkeyWords = {
    signIn: 'Sign in with your approval passkey',
    useOnLocalhost: 'Use your approval passkey',
    allow: 'Allow with passkey',
    notUsed: 'The passkey was not used. Nothing was approved.',
    createTitle: 'Create your approval passkey',
    createButton: 'Create approval passkey',
    createWaiting: 'Finish in the window that opened.',
    createDone: 'Approval passkey created. You can close this tab.',
    failedTitle: 'The passkey was not created.',
    failedCancelled: 'The window was closed or timed out. Nothing was saved.',
    failedNoAuthenticator:
      'This computer has no Windows Hello or Touch ID. Plug in a security key, then try again.',
    failedRefused: 'This computer did not accept it. Nothing was saved.',
    tryAgain:
      'Go back to the app and try again, or add one in a terminal with the Guildwise app command of this computer and: approvals passkey add',
    sectionTitle: 'Approval passkey',
    sectionEmpty: 'No approval passkey on this computer.',
  };
  const canPasskey = () =>
    typeof window.PublicKeyCredential === 'function' &&
    !!navigator.credentials &&
    location.hostname === 'localhost';

  /** One touch: navigator.credentials.get over a challenge the runner made. Returns the assertion fields, or null. */
  async function touchFor(c) {
    try {
      const cred = await navigator.credentials.get({
        publicKey: {
          challenge: toBuf(c.challenge),
          rpId: c.rpId,
          allowCredentials: c.allowCredentials.map((id) => ({ type: 'public-key', id: toBuf(id) })),
          userVerification: 'required',
          timeout: c.timeout,
        },
      });
      if (!cred) return null;
      return {
        credentialId: toB64u(cred.rawId),
        clientDataJSON: toB64u(cred.response.clientDataJSON),
        authenticatorData: toB64u(cred.response.authenticatorData),
        signature: toB64u(cred.response.signature),
      };
    } catch {
      return null;
    }
  }

  async function signInPasskey() {
    const c = await api('POST', '/api/passkey/session-challenge', {});
    if (c.status !== 200) return false;
    const a = await touchFor(c.data);
    if (!a) return false;
    const r = await api('POST', '/api/passkey/session', { nonce: c.data.nonce, ...a });
    if (r.status !== 200) return false;
    S.token = r.data.token;
    S.passkeySession = true;
    return true;
  }

  const SAFETY_ACTIONS = [
    'trust.profile',
    'trust.depsRepo.remove',
    'devops.grant',
    'devops.revoke',
    'devops.requests',
    'devops.install',
    'devops.toolInstall',
    'devops.hygiene',
    'ceiling.set',
    'repo.scripts',
    'deploy.mode',
    'maintenance.on',
  ];

  /** Posts one change. On a passkey session everything but a refusal needs a fresh touch bound to this exact change. */
  async function postChange(change) {
    const free = ['held.deny', 'held.denyGroup', 'localPasskey.remove', 'maintenance.off'].includes(
      change.action,
    );
    // A6: the safety settings need the approval passkey of this computer; a paired browser signs in with it first
    if (!S.passkeySession && SAFETY_ACTIONS.includes(change.action)) {
      if (!(await signInPasskey()))
        return {
          status: 403,
          data: {
            error:
              'Confirm this with your approval passkey. If this computer has none, create one first or change it in the terminal with the Guildwise app command of this computer and: setup',
          },
        };
    }
    if (!S.passkeySession || free) return api('POST', '/api/change', change);
    const c = await api('POST', '/api/passkey/change-challenge', { change });
    if (c.status !== 200) return c;
    const a = await touchFor(c.data);
    if (!a) return { status: 403, data: { error: passkeyWords.notUsed } };
    return api('POST', '/api/passkey/change', { change, nonce: c.data.nonce, ...a });
  }

  /** The page of the link from `approvals passkey add`: creates the passkey with the operating system. */
  function showRegister(token) {
    const app = document.getElementById('app');
    const note = h('p', { class: 'muted' });
    const fail = (reason, text) => {
      api('POST', '/api/passkey/register/failed', { token, reason });
      app.replaceChildren(
        h(
          'section',
          { class: 'panel narrow' },
          h('h1', { text: passkeyWords.failedTitle }),
          h('p', { class: 'error', text }),
          h('p', { class: 'muted', text: passkeyWords.tryAgain }),
        ),
      );
    };
    const btn = h('button', { class: 'btn primary', type: 'button', text: passkeyWords.createButton });
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      note.textContent = passkeyWords.createWaiting;
      const o = await api('POST', '/api/passkey/register/options', { token });
      if (o.status !== 200) {
        btn.disabled = false;
        note.textContent = o.data.error || `error ${o.status}`;
        return;
      }
      const pk = o.data;
      let cred;
      try {
        cred = await navigator.credentials.create({
          publicKey: {
            ...pk,
            challenge: toBuf(pk.challenge),
            user: { ...pk.user, id: toBuf(pk.user.id) },
            excludeCredentials: pk.excludeCredentials.map((e) => ({ type: e.type, id: toBuf(e.id) })),
          },
        });
      } catch (err) {
        const name = err && err.name;
        if (name === 'NotSupportedError') return fail('no_authenticator', passkeyWords.failedNoAuthenticator);
        if (name === 'InvalidStateError') return fail('refused', passkeyWords.failedRefused);
        return fail('cancelled', passkeyWords.failedCancelled);
      }
      if (!cred) return fail('cancelled', passkeyWords.failedCancelled);
      const r = cred.response;
      const body = {
        token,
        credentialId: toB64u(cred.rawId),
        clientDataJSON: toB64u(r.clientDataJSON),
        authenticatorData: toB64u(r.getAuthenticatorData()),
        publicKey: btoa(String.fromCharCode(...new Uint8Array(r.getPublicKey()))),
        alg: r.getPublicKeyAlgorithm(),
        transports: typeof r.getTransports === 'function' ? r.getTransports() : [],
      };
      const done = await api('POST', '/api/passkey/register', body);
      if (done.status !== 200) return fail('refused', passkeyWords.failedRefused);
      app.replaceChildren(
        h(
          'section',
          { class: 'panel narrow' },
          h('h1', { text: passkeyWords.createTitle }),
          h('p', { text: passkeyWords.createDone }),
          h('a', { class: 'btn', href: '/', text: passkeyWords.signIn }),
        ),
      );
    });
    app.replaceChildren(
      h(
        'section',
        { class: 'panel narrow' },
        h('h1', { text: passkeyWords.createTitle }),
        h('p', {
          text: 'Windows Hello, Touch ID or a security key signs your approvals on this computer. The passkey stays on this computer.',
        }),
        btn,
        note,
      ),
    );
  }

  // ------------------------------------------------------------ sign-in page (pairing)
  function showSignIn(note) {
    stopTimers();
    S.token = null;
    const app = document.getElementById('app');
    const steps = h('div', { class: 'steps' });
    const start = h('button', { class: 'btn primary', type: 'button', text: 'Pair this browser' });
    start.addEventListener('click', async () => {
      start.disabled = true;
      try {
        if (!S.key) S.key = await makeKey();
        const r = await api('POST', '/api/pair', { spki: S.key.spki });
        if (r.status !== 200) throw new Error(r.data.error || `error ${r.status}`);
        steps.replaceChildren(...pairSteps(r.data));
        S.pairTimer = setInterval(async () => {
          if (await signIn()) showMain();
        }, 3000);
      } catch (err) {
        start.disabled = false;
        steps.replaceChildren(h('p', { class: 'error', text: `Could not start pairing: ${err.message}` }));
      }
    });
    S.passkeySession = false;
    let passkeyBlock = null;
    if (S.hello && S.hello.approvalPasskey) {
      if (canPasskey()) {
        const pkBtn = h('button', { class: 'btn primary', type: 'button', text: passkeyWords.signIn });
        const pkErr = h('p', { class: 'error' });
        pkBtn.addEventListener('click', async () => {
          pkBtn.disabled = true;
          if (await signInPasskey()) showMain();
          else {
            pkBtn.disabled = false;
            pkErr.textContent = passkeyWords.notUsed;
          }
        });
        passkeyBlock = h('div', { class: 'actions' }, pkBtn, pkErr);
      } else if (location.hostname !== 'localhost' && S.hello.passkeyHost) {
        passkeyBlock = h(
          'p',
          null,
          h('a', { href: S.hello.passkeyHost + '/', text: passkeyWords.useOnLocalhost }),
        );
      }
    }
    app.replaceChildren(
      h(
        'section',
        { class: 'panel narrow' },
        passkeyBlock,
        h('h1', { text: 'Pair this browser' }),
        note ? h('p', { class: 'notice', text: note }) : null,
        h('p', {
          text: 'This page can change what this computer allows. So that only you can use it, each browser is paired once by typing one command on this computer.',
        }),
        start,
        steps,
      ),
    );
  }
  // No installer asks about this browser: the code, large, with its own Copy; then the command for a terminal.
  function pairSteps(p, note) {
    return [
      note ? h('p', { class: 'notice', text: note }) : null,
      h('p', { text: 'Type this code where setup asks for it in your terminal:' }),
      h(
        'div',
        { class: 'pair-code-box' },
        h('div', { class: 'pair-code', text: p.code }),
        copyButton(p.code),
      ),
      h('h2', { text: 'Setup not running?' }),
      h('p', {
        text: 'Paste this command into a terminal on this computer and press Enter. Type yes when it asks.',
      }),
      commandBox(p.command),
      h(
        'p',
        { class: 'muted' },
        'Fingerprint ',
        h('strong', { text: p.fingerprint }),
        ' (the terminal shows the same). This page opens by itself. The code works for 10 minutes.',
      ),
    ].filter(Boolean);
  }

  // The installer opened this page and asks about this browser: the check text to compare, large.
  function installerSteps(checkText, state) {
    if (state === 'refused')
      return [
        h('p', {
          class: 'error',
          text: 'This browser was not paired. Setup did not get a yes.',
        }),
      ];
    return [
      h('p', { text: 'Setup in your terminal asks: Pair the browser that shows' }),
      h('div', { class: 'check-text', text: checkText }),
      h('p', {
        text: 'If setup shows the same, type yes there and press Enter. This page opens by itself.',
      }),
    ];
  }

  // Pairing the browser the installer opened (#pair=<token>): no click and nothing to type here.
  async function showInstallerPair(install) {
    stopTimers();
    S.token = null;
    S.passkeySession = false;
    const app = document.getElementById('app');
    const steps = h('div', { class: 'steps' });
    app.replaceChildren(
      h('section', { class: 'panel narrow' }, h('h1', { text: 'Pair this browser' }), steps),
    );
    const manual = async (note) => {
      stopTimers();
      try {
        const r = await api('POST', '/api/pair', { spki: S.key.spki });
        if (r.status !== 200) throw new Error(r.data.error || `error ${r.status}`);
        steps.replaceChildren(...pairSteps(r.data, note));
        S.pairTimer = setInterval(async () => {
          if (await signIn()) showMain();
        }, 3000);
      } catch (err) {
        steps.replaceChildren(h('p', { class: 'error', text: `Could not start pairing: ${err.message}` }));
      }
    };
    try {
      if (!S.key) S.key = await makeKey();
      const r = await api('POST', '/api/pair', { spki: S.key.spki, install });
      if (r.status !== 200) throw new Error(r.data.error || `error ${r.status}`);
      const p = r.data;
      if (p.installer !== 'waiting') {
        steps.replaceChildren(
          ...pairSteps(
            p,
            p.installNote === 'used'
              ? 'This pairing link was already used. If setup asks about a browser, answer no.'
              : 'Setup is no longer waiting. This browser is not paired yet.',
          ),
        );
        S.pairTimer = setInterval(async () => {
          if (await signIn()) showMain();
        }, 3000);
        return;
      }
      // the page computes the check text from its own key: a swapped request would not match the terminal
      const checkText = S.key.keyHash.slice(0, 8);
      steps.replaceChildren(...installerSteps(checkText, 'waiting'));
      let busy = false;
      S.pairTimer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          if (await signIn()) return showMain();
          const st = await api('POST', '/api/pair/state', { code: p.code });
          const state = st.data.state;
          if (state === 'refused') {
            stopTimers();
            const again = h('button', {
              class: 'btn primary',
              type: 'button',
              text: 'Pair with a code instead',
            });
            again.addEventListener('click', () => manual(null));
            steps.replaceChildren(...installerSteps(checkText, 'refused'), again);
          } else if (state === 'none') {
            stopTimers();
            steps.replaceChildren(
              ...pairSteps(p, 'Setup is no longer waiting. This browser is not paired yet.'),
            );
            S.pairTimer = setInterval(async () => {
              if (await signIn()) showMain();
            }, 3000);
          }
        } finally {
          busy = false;
        }
      }, 1500);
    } catch (err) {
      steps.replaceChildren(h('p', { class: 'error', text: `Could not start pairing: ${err.message}` }));
    }
  }

  // ------------------------------------------------------------ main page
  function renderStatus(st) {
    const servers = st.servers.length
      ? st.servers.map((s) =>
          h(
            'span',
            { class: 'server' },
            `${s.host} `,
            s.connected ? badge('Connected', 'ok') : badge('Not connected', 'warn'),
          ),
        )
      : [h('span', { text: 'Not paired with a server' })];
    return h(
      'section',
      { class: 'panel' },
      h('h2', { text: 'This computer' }),
      st.policyError
        ? h('p', {
            class: 'error',
            text: `The local settings file is not valid, so the safe defaults apply: ${st.policyError}`,
          })
        : null,
      row('Guildwise app version', st.version),
      row('Guildwise server', ...servers),
      row('Instance', st.instance),
      row('Account the Guildwise app uses', st.runnerUser),
      row('Docker', st.docker),
      row(
        'Working now',
        st.shifts.length
          ? h(
              'ul',
              { class: 'plain' },
              st.shifts.map((s) => h('li', { text: s.title })),
            )
          : 'Nothing is running',
      ),
      row(
        'Setup',
        st.setupDone
          ? badge('Finished', 'ok')
          : h(
              'span',
              null,
              badge('Not finished', 'warn'),
              ' Run this on this computer: ',
              commandBox(st.setupCommand),
            ),
      ),
    );
  }

  /** UAT 1.10.0 finding 3: a DevOps request waiting for a switch of this computer, one card per request. */
  function blockedCard(b) {
    return h(
      'div',
      { class: 'card', 'data-blocked': b.requestId },
      h('div', { class: 'card-head' }, h('strong', { text: 'A DevOps request waits for a setting' })),
      h('p', {
        text: `${b.agentName} needs "${b.switchLabel}" for: ${b.summary}. That setting is off for this computer, so the request waits. It continues by itself once the setting is on; nothing is retried meanwhile.`,
      }),
      b.switch === 'allowInstall'
        ? h(
            'div',
            null,
            h('button', {
              class: 'btn primary',
              type: 'button',
              text: 'Let DevOps helpers install tools',
              onclick: () =>
                ask(
                  'Let the DevOps helpers install the tools your projects need, in the Guildwise app’s own folder?',
                  null,
                  'Yes, allow',
                  async () => send({ action: 'devops.install', on: true }),
                ),
            }),
            h('p', { class: 'muted', text: 'Or paste this on this computer:' }),
            commandBox(b.command),
          )
        : h('p', {
            text: `Turn on "${b.switchLabel}" on the website: Computers page, this computer, DevOps engineer.`,
          }),
    );
  }

  /**
   * quiet-approvals: the Desk links here as `/#held=<id>`. Only a well-formed id is taken, and it only marks and scrolls
   * to that item: nothing is approved or filled in from the link.
   */
  function linkedHeldId() {
    const hash = typeof location !== 'undefined' ? location.hash || '' : '';
    const m = /^#held=([a-z0-9]{6,32})$/.exec(hash);
    return m ? m[1] : null;
  }
  function renderWaiting(items, blocked) {
    const waits = (blocked || []).map(blockedCard);
    const linked = linkedHeldId();
    const list = items.map((it) =>
      h(
        'div',
        { class: it.id === linked ? 'card linked' : 'card', id: `held-${it.id}` },
        h('div', { class: 'card-head' }, h('strong', { text: it.what }), badge(it.kind, '')),
        h('p', { text: it.summary }),
        it.group
          ? h(
              'ol',
              { class: 'list' },
              it.group.actions.map((a) => h('li', { text: a.label })),
            )
          : null,
        it.group && it.group.ranWithout.length
          ? h(
              'div',
              null,
              h('p', { class: 'muted', text: 'Runs without your yes:' }),
              h(
                'ul',
                { class: 'plain' },
                it.group.ranWithout.map((l) => h('li', { text: l })),
              ),
            )
          : null,
        it.note ? h('p', { class: 'muted', text: it.note }) : null,
        // the Desk's passkey dialog shows the same code for this exact request: compare them before you approve there
        typeof it.requestCode === 'string' && it.requestCode
          ? h('p', { class: 'muted request-code', text: `Request code ${it.requestCode}` })
          : null,
        h('p', { class: 'muted', text: `Asked ${when(it.createdAt)}. Waits until ${when(it.expiresAt)}.` }),
        it.terminalOnly
          ? h(
              'div',
              null,
              h('p', { text: 'This one is approved in a terminal on this computer:' }),
              commandBox(it.command),
            )
          : h(
              'div',
              { class: 'actions' },
              h('button', {
                class: 'btn primary',
                type: 'button',
                text: 'Look and approve',
                onclick: () => confirmHeld(it, true),
              }),
              // p8: only on an item that names folders to write in
              it.writes && it.writes.length
                ? h('button', {
                    class: 'btn',
                    type: 'button',
                    text: 'Yes, and always for these folders',
                    onclick: () => confirmHeld(it, true, true),
                  })
                : null,
              h('button', {
                class: 'btn',
                type: 'button',
                text: 'Deny',
                onclick: () => confirmHeld(it, false),
              }),
            ),
      ),
    );
    return h(
      'section',
      { class: 'panel' },
      h('h2', { text: 'Waiting for your yes' }),
      waits,
      list.length || waits.length
        ? list
        : h('p', { class: 'muted', text: 'Nothing is waiting for your yes.' }),
    );
  }

  function check(label, sub, checked, onChange, disabled) {
    const box = h('input', { type: 'checkbox', checked, disabled });
    box.addEventListener('change', () => onChange(box));
    return h(
      'label',
      { class: `check${disabled ? ' off' : ''}` },
      box,
      h('span', null, h('span', { text: label }), sub ? h('small', { text: sub }) : null),
    );
  }
  /**
   * Per deploy target: pinned publishes must also match the exact version (a new version asks again; a passkey may
   * approve it). "Every target" covers targets added later too; while it is on, the per-target ticks are shown ticked.
   */
  function pinCommitBlock(d) {
    const all = !!d.pinCommitAll;
    const targets = d.targets || [];
    const label = (t) =>
      t.seen ? `${t.name} (${t.env}, ${t.projectKey})` : `${t.id} (not seen on this computer)`;
    return h(
      'div',
      { id: 'deploy-pin-commit' },
      h('p', {
        text: 'Pinned publishes must also match the exact version (a new version asks again; a passkey can approve it):',
      }),
      check(
        'Every target, also new ones',
        'Safer: every new version asks again.',
        all,
        toggle(
          (on) =>
            on
              ? 'Make pinned publishes to every target ask again for every new version?'
              : 'Let pinned publishes run any new version, unless you tick a target below?',
          (on) => ({ action: 'deploy.pinCommit', target: '*', on }),
        ),
      ),
      ...targets.map((t) =>
        check(
          label(t),
          all ? "Untick 'Every target' first." : t.seen ? t.id : null,
          all || t.pinCommit,
          toggle(
            (on) =>
              on
                ? `Make pinned publishes to ${t.name || t.id} ask again for every new version?`
                : `Let pinned publishes to ${t.name || t.id} run any new version without asking?`,
            (on) => ({ action: 'deploy.pinCommit', target: t.id, on }),
          ),
          all,
        ),
      ),
    );
  }
  /** A12: the trust profile. Strict: ask for everything. Standard: the routine jobs listed here run without asking. */
  // A12.4: the repositories whose dependency installs run without asking; one click removes one (narrowing)
  function depsReposBlock(a, note) {
    const repos = a.dependencyInstallRepos || [];
    if (!repos.length) return null;
    return h(
      'div',
      { id: 'trust-deps-repos' },
      h('p', { text: 'Dependency installs without asking (accepted at setup):' }),
      h(
        'ul',
        null,
        ...repos.map((r) =>
          h(
            'li',
            null,
            h('span', { text: `${r} ` }),
            h('button', {
              class: 'btn',
              type: 'button',
              text: 'Remove',
              'aria-label': `Remove ${r}`,
              onclick: async () => {
                const err = await send({ action: 'trust.depsRepo.remove', repo: r });
                if (err) note.textContent = err;
                else refresh();
              },
            }),
          ),
        ),
      ),
    );
  }

  function trustProfileBlock(a) {
    if (!a.trustProfile) return null;
    const standard = a.trustProfile === 'standard';
    const list = h('ul', null, ...(a.trustProfileContents || []).map((t) => h('li', { text: t })));
    const note = h('p', { class: 'muted', text: '' });
    // A6: no typed sentence; either switch asks for this computer's approval passkey (see postChange)
    const switchTo = (profile, text) =>
      h('button', {
        class: 'btn',
        type: 'button',
        text,
        onclick: async () => {
          const err = await send({ action: 'trust.profile', profile });
          if (err) note.textContent = err;
          else refresh();
        },
      });
    return h(
      'div',
      { id: 'trust-profile', class: 'card linked' },
      h('h3', { text: `Careful by default: ${standard ? 'Balanced' : 'Strict'}` }),
      h('p', {
        text: standard
          ? 'Balanced: these routine jobs run without asking you. Anything else still asks, and says what is beyond the choice.'
          : 'Strict: every DevOps action asks you first. Balanced would let these routine jobs run without asking:',
      }),
      list,
      standard ? depsReposBlock(a, note) : null,
      h('p', { class: 'muted', text: 'Changing this asks for your approval passkey.' }),
      standard
        ? switchTo('strict', 'Switch to Strict (ask for everything)')
        : switchTo('standard', 'Switch to Balanced'),
      note,
    );
  }

  /** A checkbox change asks first; a cancel puts the box back. */
  const toggle = (question, change) => (box) => {
    const want = box.checked;
    box.checked = !want;
    ask(question(want), null, want ? 'Yes, allow' : 'Yes, turn off', async () => send(change(want)));
  };

  /**
   * quiet-approvals phase B: the most DevOps may ever be given from the Desk (`/#ceiling`). The Desk links here; the link
   * fills in nothing: the owner picks or types every change on this page.
   */
  function ceilingSection(c) {
    if (!c) return null;
    const ceil = (over) => ({
      action: 'ceiling.set',
      docker: c.docker,
      containerEgress: c.containerEgress,
      mountRoots: c.mountRoots,
      ...over,
    });
    const folder = h('input', {
      type: 'text',
      placeholder: '/full/path/of/a/folder',
      'aria-label': 'Folder',
    });
    return h(
      'div',
      { id: 'ceiling' },
      h('h3', { text: 'The most DevOps may get (from a Desk click)' }),
      h('p', {
        class: 'muted',
        text: 'A click on the website can allow DevOps up to this limit and never past it. Only this page changes it.',
      }),
      check(
        'Docker (DevOps: only Guildwise’s own containers, through a gatekeeper; run environments: the docker/compose steps of projects that allow Docker)',
        null,
        c.docker,
        toggle(
          (on) =>
            on ? 'Let a Desk click give DevOps Docker?' : 'Never give DevOps Docker from a Desk click?',
          (on) => ceil({ docker: on }),
        ),
      ),
      check(
        'Internet for test containers',
        'Safe choice: off. Most test services (databases, mail catchers) need none.',
        c.containerEgress,
        toggle(
          (on) =>
            on
              ? 'Let a Desk click give test containers the internet? A changed recipe still asks again.'
              : 'Never give test containers the internet?',
          (on) => ceil({ containerEgress: on }),
        ),
      ),
      h('p', { text: 'Extra folders a Desk click may give DevOps:' }),
      ...(c.mountRoots.length
        ? c.mountRoots.map((r) =>
            h(
              'div',
              { class: 'actions' },
              h('code', { text: r }),
              h('button', {
                class: 'btn',
                type: 'button',
                text: 'Remove',
                onclick: () =>
                  ask(`Stop giving DevOps ${r}?`, null, 'Yes, remove', async () =>
                    send(ceil({ mountRoots: c.mountRoots.filter((x) => x !== r) })),
                  ),
              }),
            ),
          )
        : [h('p', { class: 'muted', text: 'None (safe).' })]),
      h(
        'div',
        { class: 'actions' },
        folder,
        h('button', {
          class: 'btn',
          type: 'button',
          text: 'Add folder',
          onclick: () => {
            const v = folder.value.trim();
            if (!v) return;
            ask(`Let a Desk click give DevOps the folder ${v}?`, null, 'Yes, add', async () =>
              send(ceil({ mountRoots: [...c.mountRoots, v] })),
            );
          },
        }),
      ),
    );
  }

  /**
   * p8 (S2): the folders DevOps always writes, per organization, as text, each with Remove only. A folder is added only by
   * "Yes, and always for these folders" on a waiting item; this page never adds one.
   */
  function writeFoldersSection(list, command) {
    if (!list) return null;
    return h(
      'div',
      { id: 'write-folders' },
      h('h3', { text: 'Folders DevOps always writes' }),
      list.length
        ? list.map((o) =>
            h(
              'div',
              { class: 'card' },
              h('p', {
                text: `${o.orgName}${o.inUse ? '' : ' (not used: this DevOps helper is not granted here now)'}`,
              }),
              o.folders.map((f) =>
                h(
                  'div',
                  { class: 'actions' },
                  h('code', { text: f }),
                  h('button', {
                    class: 'btn',
                    type: 'button',
                    text: 'Remove',
                    onclick: () =>
                      ask(`Stop letting DevOps write ${f} without asking?`, null, 'Yes, remove', async () =>
                        send({ action: 'writeFolder.remove', orgId: o.orgId, path: f }),
                      ),
                  }),
                ),
              ),
            ),
          )
        : h('p', { class: 'muted', text: 'None. A waiting DevOps item that names folders can add them.' }),
      command ? commandBox(command) : null,
    );
  }

  /** UAT 1.10.0 finding 2: a grant that names an old helper, with the one-click fix. */
  function staleGrant(o, helper) {
    return h(
      'div',
      { class: 'notice', 'data-stale-grant': o.orgId },
      h('p', {
        text: `The permission for ${o.orgName} still names an old DevOps helper (agent ${String(o.grantedAgentId || '').slice(0, 8)}), so ${helper} cannot work here. This happens after a reinstall or when a new helper was hired.`,
      }),
      h('button', {
        class: 'btn primary',
        type: 'button',
        text: 'Use the current helper',
        onclick: () =>
          ask(
            `Give the permission to ${o.orgName}'s current ${helper} instead of the old one?`,
            null,
            'Yes, use the current helper',
            async () => send({ action: 'devops.grant', orgId: o.orgId }),
          ),
      }),
    );
  }

  /**
   * The maintenance permission per organization (`/#maintenance`). Turning on needs the approval passkey; turning off
   * needs no confirmation and stops it at once. The words come from the runner (one place).
   */
  function maintenanceSection(list, words) {
    if (!list || !words) return null;
    return h(
      'div',
      { id: 'maintenance' },
      h('h3', { text: words.title }),
      list.length
        ? list.map((o) => {
            const box = h('input', { type: 'checkbox', checked: o.on, 'data-maintenance': o.orgId });
            box.addEventListener('change', () => {
              const want = box.checked;
              box.checked = !want;
              if (!want) {
                // switching off: no question, it stops at once
                void send({ action: 'maintenance.off', orgId: o.orgId }).then((err) => {
                  if (err) ask(err, null, 'OK', async () => null);
                  else void refresh();
                });
                return;
              }
              ask(`${words.turnOn}: ${words.title} for ${o.orgName}?`, o.bounds, words.turnOn, async () =>
                send({ action: 'maintenance.on', orgId: o.orgId }),
              );
            });
            return h(
              'div',
              { class: 'card' },
              h(
                'label',
                { class: 'check' },
                box,
                h(
                  'span',
                  null,
                  h('span', { text: `${o.orgName}: ${o.on ? o.value : words.valueOff}` }),
                  h('small', { text: o.line }),
                  h('small', { text: o.bounds }),
                  h('small', { text: words.off }),
                ),
              ),
            );
          })
        : h('p', { class: 'muted', text: 'No organization is offered to this computer yet.' }),
    );
  }

  function renderAllows(a) {
    const devops = a.devops.flatMap((o) => {
      const helper = o.agentName ? `DevOps helper "${o.agentName}"` : 'its DevOps helper';
      const stale = o.grantedOther && o.agentId ? [staleGrant(o, helper)] : [];
      return [
        ...stale,
        check(
          `${o.orgName}: let ${helper} work outside the safety box`,
          o.agentId ? `The server says you are ${o.role} there.` : 'No DevOps helper on this computer yet.',
          o.granted,
          toggle(
            (on) =>
              on
                ? `Let ${o.orgName}'s ${helper} install tools and run commands on this computer outside the safety box?`
                : `Stop ${o.orgName}'s ${helper} from working outside the safety box here?`,
            (on) => ({ action: on ? 'devops.grant' : 'devops.revoke', orgId: o.orgId }),
          ),
          !o.agentId,
        ),
      ];
    });
    const repos = a.repos.map((r) =>
      check(
        `Let "${r.name}" run its own install scripts`,
        `${r.url} · they run outside the safety box`,
        r.allowed,
        toggle(
          (on) =>
            on
              ? `Let "${r.name}" run its own install scripts on this computer?`
              : `Stop "${r.name}" from running install scripts here?`,
          (on) => ({ action: 'repo.scripts', url: r.url, allow: on }),
        ),
      ),
    );
    const pk = a.passkeys;
    return h(
      'section',
      { class: 'panel' },
      h('h2', { text: 'What this computer allows' }),
      trustProfileBlock(a),
      // quiet-approvals: shown while rows 8 or 9 were never chosen here (they ask until then)
      a.fewerQuestions
        ? h(
            'div',
            { class: 'card linked' },
            h('strong', { text: 'New: fewer questions' }),
            h('p', {
              text: 'Tick the two boxes below (tool downloads and the daily tidy-up) and these routine jobs stop asking you. Anything else still asks.',
            }),
          )
        : null,
      h('h3', { text: 'DevOps helpers' }),
      devops.length
        ? devops
        : h('p', { class: 'muted', text: 'No organization offers a DevOps helper to this computer yet.' }),
      check(
        'Let DevOps helpers install the tools your projects need',
        'The website’s “Install packages and tools” switch for this computer, sent from here. In the Guildwise app’s own folder, never system-wide. Safe choice: off.',
        a.devopsInstall,
        toggle(
          (on) =>
            on
              ? 'Let the DevOps helpers install the tools your projects need?'
              : 'Stop the DevOps helpers from installing tools here?',
          (on) => ({ action: 'devops.install', on }),
        ),
      ),
      // quiet-approvals row 8: this computer's own downloads, kept apart from the website switch above (row 7)
      check(
        'DevOps may download the tools projects need without asking',
        'Only downloads with a published checksum, into the Guildwise app’s own folder. Anything else still asks you.',
        a.toolInstall,
        toggle(
          (on) =>
            on
              ? 'Let DevOps download the tools projects need (checksum-checked) without asking you each time?'
              : 'Ask you first before DevOps downloads a tool?',
          (on) => ({ action: 'devops.toolInstall', on }),
        ),
      ),
      // quiet-approvals row 9
      check(
        'Tidy the code folders every day without asking',
        'A fixed routine (no AI): it saves unfinished work and removes only branches this computer pushed.',
        a.hygiene,
        toggle(
          (on) =>
            on
              ? 'Tidy the code folders every day without asking you?'
              : 'Ask you first before each daily tidy-up?',
          (on) => ({ action: 'devops.hygiene', mode: on ? 'run' : 'ask' }),
        ),
      ),
      check(
        'Let DevOps tasks from the website start without asking me',
        'Safe choice: off. With it on, helpers may also leave the inner safety box without asking; they still stay in the outer box.',
        a.devopsRequests === 'auto',
        toggle(
          (on) =>
            on
              ? 'Let DevOps tasks start without asking you first? Helpers may then also leave the inner safety box without asking; they still stay in the outer box.'
              : 'Ask you first before each DevOps task?',
          (on) => ({ action: 'devops.requests', mode: on ? 'auto' : 'ask' }),
        ),
      ),
      ceilingSection(a.ceiling),
      writeFoldersSection(a.writeFolders, a.writeFoldersCommand),
      maintenanceSection(a.maintenance, a.maintenanceWords),
      h('h3', { text: 'Install scripts' }),
      repos.length
        ? repos
        : h('p', { class: 'muted', text: 'No code project is offered to this computer yet.' }),
      h('h3', { text: 'Publishing your apps' }),
      check(
        'Allow publishing from this computer (each publish still asks you)',
        null,
        a.deploy.mode === 'ask',
        toggle(
          (on) =>
            on
              ? 'Allow publishing from this computer? Each publish still waits for your yes.'
              : 'Never publish from this computer?',
          (on) => ({ action: 'deploy.mode', mode: on ? 'ask' : 'off' }),
        ),
      ),
      pinCommitBlock(a.deploy),
      a.deploy.pins
        ? h(
            'div',
            { class: 'actions' },
            h('span', {
              class: 'muted',
              text: `${a.deploy.pins} pinned publish${a.deploy.pins === 1 ? '' : 'es'} run without asking. `,
            }),
            h('button', {
              class: 'btn small',
              type: 'button',
              text: 'Forget them',
              onclick: () =>
                ask('Forget every pinned publish? Each will ask again.', null, 'Yes, forget', () =>
                  send({ action: 'deploy.unpin', hash: 'all' }),
                ),
            }),
          )
        : null,
      a.formatterPins.length ? h('h3', { text: 'Approved release formats' }) : null,
      a.formatterPins.map((f) =>
        h(
          'div',
          { class: 'actions' },
          h('code', { text: f.slice(0, 16) }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: 'Remove',
            onclick: () =>
              ask('Remove this approved release format?', null, 'Yes, remove', () =>
                send({ action: 'formatter.pin', hash: f, add: false }),
              ),
          }),
        ),
      ),
      h('h3', { text: passkeyWords.sectionTitle }),
      (a.approvalPasskeys || []).length
        ? null
        : h('p', {
            class: 'muted',
            text: `${passkeyWords.sectionEmpty} Create one in a terminal with the Guildwise app command of this computer and: approvals passkey add`,
          }),
      (a.approvalPasskeys || []).map((k) =>
        h(
          'div',
          { class: 'actions' },
          h('span', {
            text: `Created on ${k.name}, ${when(k.createdAt)}${k.lastUsedAt ? `, last used ${when(k.lastUsedAt)}` : ''}`,
          }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: 'Remove',
            onclick: () =>
              ask(
                `Remove the approval passkey made on ${k.name}? It can no longer approve anything.`,
                null,
                'Yes, remove',
                () => send({ action: 'localPasskey.remove', credentialId: k.credentialId }),
              ),
          }),
        ),
      ),
      h('h3', { text: 'Passkeys' }),
      pk.trusted.length || pk.offered.length
        ? null
        : h('p', { class: 'muted', text: 'No passkey is trusted or offered.' }),
      pk.trusted.map((k) =>
        h(
          'div',
          { class: 'actions' },
          h('span', { text: `${k.name || 'Passkey'} (trusted)` }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: 'Remove',
            onclick: () =>
              ask(
                `Stop trusting passkey "${k.name || k.credentialId.slice(0, 12)}"?`,
                null,
                'Yes, remove',
                () => send({ action: 'passkey.remove', credentialId: k.credentialId }),
              ),
          }),
        ),
      ),
      pk.offered.map((k) =>
        h(
          'div',
          { class: 'actions' },
          h('span', { text: `${k.name} (offered by the server, not trusted)` }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: 'Trust',
            onclick: () =>
              ask(
                `Trust passkey "${k.name}" (made ${when(k.createdAt)})? It can then approve a pinned publish at a new version and a recipe change.`,
                null,
                'Yes, trust',
                () => send({ action: 'passkey.trust', credentialId: k.credentialId }),
              ),
          }),
        ),
      ),
      (a.vaultRemotes || []).length ? h('h3', { text: 'Online locations for shared notes' }) : null,
      (a.vaultRemotes || []).map((v) =>
        h(
          'div',
          { class: 'actions' },
          h('span', { text: `${v.remote} (approved; set-up with it runs without asking)` }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: 'Forget',
            onclick: () =>
              ask(
                `Forget ${v.remote}? The next set-up that uses it waits for your yes again.`,
                null,
                'Yes, forget',
                () => send({ action: 'vault.forget', vaultId: v.vaultId, remote: v.remote }),
              ),
          }),
        ),
      ),
      h('h3', { text: 'Changed only in a terminal' }),
      h(
        'div',
        { class: 'ro' },
        a.readOnly.map((r) =>
          h(
            'div',
            { class: 'ro-row' },
            h('span', { class: 'label', text: r.label }),
            h('span', { class: 'value', text: r.value }),
            h('code', { class: 'small', text: r.command }),
          ),
        ),
      ),
    );
  }

  function renderState(state) {
    return [
      renderStatus(state.status),
      renderWaiting(state.waiting, state.blocked),
      renderAllows(state.allows),
    ];
  }

  // ------------------------------------------------------------ confirm dialog
  /**
   * gate-fixes-6 (R4): the children of a confirm dialog, only the ones that exist. `Element.append(null)` renders the
   * text "null", which showed "nullnull" in the ceiling dialog.
   */
  function dialogChildren(question, detail, extra, err, actions) {
    return [
      h('p', { class: 'q', text: question }),
      detail ? h('pre', { class: 'detail', text: detail }) : null,
      extra || null,
      err,
      actions,
    ].filter(Boolean);
  }

  function ask(question, detail, yes, onYes, extra) {
    const dlg = h('dialog', { class: 'dialog' });
    const close = () => {
      S.dialogOpen = false;
      dlg.close();
      dlg.remove();
    };
    const err = h('p', { class: 'error' });
    const yesBtn = h('button', { class: 'btn primary', type: 'button', text: yes });
    yesBtn.addEventListener('click', async () => {
      yesBtn.disabled = true;
      const msg = await onYes();
      if (msg) {
        err.textContent = msg;
        yesBtn.disabled = false;
      } else {
        close();
        refresh();
      }
    });
    dlg.append(
      ...dialogChildren(
        question,
        detail,
        extra,
        err,
        h(
          'div',
          { class: 'actions' },
          yesBtn,
          h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: close }),
        ),
      ),
    );
    dlg.addEventListener('cancel', () => {
      S.dialogOpen = false;
      dlg.remove();
    });
    document.body.appendChild(dlg);
    S.dialogOpen = true;
    dlg.showModal();
  }
  /** On a passkey session an approval is confirmed with the passkey: the drawn button says so. */
  const yesWord = (text) => (S.passkeySession ? passkeyWords.allow : text);
  function confirmHeld(it, approve, always) {
    // a grouped approval: one yes for exactly the listed steps (the hash and member versions shown here)
    if (it.group) {
      const n = it.group.members.length;
      if (!approve) {
        ask(
          `Refuse all ${n} steps of "${it.summary}"? None of them will run.`,
          it.detail,
          'Yes, refuse all',
          () =>
            send({
              action: 'held.denyGroup',
              id: it.id,
              members: it.group.members.map((m) => ({ id: m.id })),
            }),
        );
        return;
      }
      ask(
        `${it.summary}: run exactly these ${n} steps?`,
        it.detail,
        yesWord(`Yes, run these ${n} steps`),
        () =>
          send({
            action: 'held.approveGroup',
            id: it.id,
            hash: it.group.hash,
            members: it.group.members.map((m) => ({ id: m.id, version: m.version })),
          }),
      );
      return;
    }
    if (!approve) {
      ask(`Deny "${it.what}"? It will not run.`, it.detail, 'Yes, deny', () =>
        send({ action: 'held.deny', id: it.id }),
      );
      return;
    }
    const pin = it.canPin ? h('input', { type: 'checkbox' }) : null;
    const extra = pin
      ? h(
          'label',
          { class: 'check' },
          pin,
          h('span', { text: 'Also allow unchanged re-publishes of this app without asking (pin)' }),
        )
      : null;
    if (always) {
      ask(
        `${it.what}: run exactly this, and keep these folders writable for this organization's DevOps helper on every later request?`,
        `${(it.writes || []).join('\n')}\n\n${it.detail}`,
        yesWord('Yes, and always for these folders'),
        async () => {
          const r = await sendFull({
            action: 'held.approve',
            id: it.id,
            version: it.version,
            alwaysWrites: true,
          });
          // review S: approved, but nothing remembered (another engineer is granted now, or the list filled): say why
          if (r.ok && r.data?.notRemembered)
            setTimeout(
              () =>
                ask(
                  `Approved, but no folder was remembered: ${r.data.notRemembered}`,
                  null,
                  'OK',
                  async () => null,
                ),
              0,
            );
          return r.error;
        },
      );
      return;
    }
    ask(
      `${it.what}: run exactly this?`,
      it.detail,
      yesWord('Yes, approve'),
      // S2: the version shown here; a changed item is refused (409 "This item changed; look again")
      () =>
        send({
          action: 'held.approve',
          id: it.id,
          version: it.version,
          ...(pin?.checked ? { pin: true } : {}),
        }),
      extra,
    );
  }
  /** Sends one change; returns `{ ok, data, error }` (the answer's body, for messages beside a success). */
  async function sendFull(change) {
    let r = await postChange(change);
    if (r.status === 401 && (await signIn())) r = await postChange(change);
    if (r.status === 401) {
      showSignIn('Signed out. Pair or sign in again.');
      return { ok: false, data: null, error: null };
    }
    return r.status === 200
      ? { ok: true, data: r.data, error: null }
      : { ok: false, data: r.data, error: r.data?.error || `error ${r.status}` };
  }
  /** Sends one change; returns an error text, or null when it worked. */
  async function send(change) {
    let r = await postChange(change);
    if (r.status === 401 && (await signIn())) r = await postChange(change);
    if (r.status === 401) {
      showSignIn('Signed out. Pair or sign in again.');
      return null;
    }
    return r.status === 200 ? null : r.data.error || `error ${r.status}`;
  }

  // ------------------------------------------------------------ refresh
  async function refresh() {
    if (S.dialogOpen) return;
    let r = await api('GET', '/api/state');
    if (r.status === 401 && (await signIn())) r = await api('GET', '/api/state');
    if (r.status === 401) return showSignIn('This browser is not signed in any more. Pair it again.');
    if (r.status !== 200) return;
    S.state = r.data;
    S.passkeySession = r.data.status?.session === 'setup-passkey';
    renderHeader(r.data.header);
    document.getElementById('app').replaceChildren(...renderState(r.data));
    // the Desk's "needs a change on your computer" link: scroll to the limit section, nothing filled in
    if ((typeof location !== 'undefined' ? location.hash : '') === '#ceiling' && !S.scrolledTo) {
      const el = document.getElementById('ceiling');
      if (el) {
        el.scrollIntoView({ block: 'start' });
        S.scrolledTo = 'ceiling';
      }
    }
    const linked = linkedHeldId();
    if (linked && !S.scrolledTo) {
      const el = document.getElementById(`held-${linked}`);
      if (el) {
        el.scrollIntoView({ block: 'center' });
        S.scrolledTo = linked;
      }
    }
  }
  function stopTimers() {
    clearInterval(S.timer);
    clearInterval(S.pairTimer);
    S.timer = null;
    S.pairTimer = null;
  }
  function showMain() {
    stopTimers();
    refresh();
    S.timer = setInterval(refresh, 5000);
  }

  async function start() {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const theme = () => document.documentElement.setAttribute('data-theme', mq.matches ? 'dark' : 'light');
    theme();
    mq.addEventListener('change', theme);
    const hello = await api('GET', '/api/hello');
    if (hello.status !== 200) {
      document
        .getElementById('app')
        .replaceChildren(
          h('p', {
            class: 'error',
            text: 'Open this page at the 127.0.0.1 address the Guildwise app shows.',
          }),
        );
      return;
    }
    S.hello = hello.data;
    renderHeader(S.hello);
    // the link of `approvals passkey add`: the token is in the fragment, never sent to a server; remove it at once
    const m = /^#passkey-new=([A-Za-z0-9_-]{20,100})$/.exec(location.hash);
    if (m) {
      history.replaceState(null, '', location.pathname);
      if (!canPasskey()) {
        document.getElementById('app').replaceChildren(
          h('p', {
            class: 'error',
            text: 'Open this link in a browser on this computer, at the localhost address it shows.',
          }),
        );
        return;
      }
      return showRegister(m[1]);
    }
    // the installer's link: a one-time token in the fragment (never sent as a URL), removed from the address at once
    const pm = /^#pair=([A-Za-z0-9_-]{43})$/.exec(location.hash);
    if (pm) history.replaceState(null, '', location.pathname);
    S.key = await loadKey();
    if (S.key && (await signIn())) {
      // already paired: tell the waiting installer, so it does not wait for nothing
      if (pm) await api('POST', '/api/pair/known', { install: pm[1] });
      return showMain();
    }
    if (pm) return showInstallerPair(pm[1]);
    showSignIn(
      S.key
        ? 'This browser is not paired with the Guildwise app on this computer (or it was forgotten).'
        : null,
    );
  }

  // for the rendering test (a minimal DOM): the renderers, without starting anything
  self.gwApprovals = { renderState, headerText, pairSteps, installerSteps, dialogChildren };
  if (typeof document.getElementById === 'function' && document.getElementById('app')) start();
})();
