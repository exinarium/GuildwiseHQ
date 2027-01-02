// Starts the packaged desktop app and checks that it opens the setup window and loads the renderer.
// Usage: node apps/desktop/scripts/smoke-start.mjs --exe <path to the packaged executable>
// Plain Node (22+): Chromium's --remote-debugging-port, the global fetch and WebSocket. No dependencies.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PORT = 9333;
const BAD_LOG = /DeprecationWarning|\(electron\)|Uncaught|UnhandledPromiseRejection|is not a function/;

/** True for a main-process output line that shows a deprecation or a removed Electron API. */
export function badLogLine(line) {
  return BAD_LOG.test(line);
}

/** The setup window's page among the DevTools targets. */
export function pickTarget(targets) {
  return (
    targets.find(
      (t) =>
        t.type === 'page' && typeof t.url === 'string' && /\/renderer\/index\.html(?:[?#].*)?$/.test(t.url),
    ) ?? null
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const exe = arg('--exe');
  if (!exe) throw new Error('usage: smoke-start.mjs --exe <path>');
  const failures = [];
  const output = [];
  let exited = null;

  const child = spawn(exe, [`--remote-debugging-port=${PORT}`, '--enable-logging=stderr'], {
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = (d) => output.push(...String(d).split(/\r?\n/).filter(Boolean));
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });
  child.on('error', (e) => {
    exited = { code: null, signal: String(e) };
  });

  const stop = async () => {
    if (exited) return;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    } else {
      child.kill('SIGTERM');
      for (let i = 0; i < 10 && !exited; i++) await sleep(500);
      if (!exited) child.kill('SIGKILL');
    }
    for (let i = 0; i < 10 && !exited; i++) await sleep(300);
  };

  try {
    // 1. the setup window's page appears
    let target = null;
    for (let t = 0; t < 180 && !target; t++) {
      if (exited) throw new Error(`the app exited before the window opened: ${JSON.stringify(exited)}`);
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
        target = pickTarget(await res.json());
      } catch {
        // not listening yet
      }
      if (!target) await sleep(500);
    }
    if (!target) throw new Error('no renderer/index.html page within 90 s');

    // 2. DevTools protocol over the page
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('DevTools socket failed')), { once: true });
    });
    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        failures.push(`log error: ${m.params.entry.text} ${m.params.entry.url ?? ''}`);
      } else if (m.method === 'Runtime.exceptionThrown') {
        failures.push(`exception: ${JSON.stringify(m.params.exceptionDetails?.text)}`);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        failures.push(
          `console.error: ${JSON.stringify(m.params.args?.map((a) => a.value ?? a.description))}`,
        );
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression, awaitPromise = false) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
      if (r.error || r.result?.exceptionDetails) {
        throw new Error(`evaluate failed: ${JSON.stringify(r.error ?? r.result.exceptionDetails.text)}`);
      }
      return r.result?.result?.value;
    };
    await send('Log.enable');
    await send('Runtime.enable');

    // 3. the setup window is shown and React rendered
    const shown =
      "document.title === 'Guildwise setup' && !!document.getElementById('root') && " +
      "document.getElementById('root').childElementCount > 0 && document.visibilityState === 'visible'";
    let ok = false;
    for (let t = 0; t < 60 && !ok; t++) {
      ok = (await evaluate(shown)) === true;
      if (!ok) await sleep(500);
    }
    if (!ok) failures.push("the setup window did not show ('Guildwise setup', #root rendered, visible)");

    // 4. the preload bridge and the update check through the real IPC path
    if (
      (await evaluate("window.guildwise.getState().then((s) => typeof s?.os === 'string')", true)) !== true
    ) {
      failures.push('guildwise.getState() did not answer through the bridge');
    }
    if (
      (await evaluate("window.guildwise.update('check').then((v) => typeof v?.state === 'string')", true)) !==
      true
    ) {
      failures.push("guildwise.update('check') did not answer");
    }

    await sleep(3000); // late errors
    ws.close();
  } catch (e) {
    failures.push(String(e?.message ?? e));
  } finally {
    await stop();
  }

  for (const line of output.filter(badLogLine)) failures.push(`main process: ${line}`);
  console.log('--- main process output ---');
  console.log(output.join('\n'));
  console.log('---------------------------');
  if (failures.length) {
    console.error(`Smoke start FAILED:\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  console.log('Smoke start passed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
