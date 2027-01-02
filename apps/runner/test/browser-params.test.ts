import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { BROWSER_USAGE, browserCallParams } from '../src/browser/params.ts';
import { IpcServer } from '../src/ipc/server.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function cli() {
  const rpcs: Array<{ method: string; params: unknown }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true }) as never,
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return { ok: true, result: 'done' };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => {
      throw new Error('no files');
    },
  };
  return { run: (argv: string[]) => runAom(['browser', ...argv], ctx), rpcs, out, err };
}

const USAGE = `aom browser: ${BROWSER_USAGE}\n`;

// argv -> the params `aom browser` sends, or null for the usage refusal (pinned against the code before the shared checks)
const TABLE: Array<[string[], Record<string, unknown> | null]> = [
  [[], null],
  [['hover', 'a'], null],
  [['open'], null],
  [['open', ''], null],
  [['open', 'http://127.0.0.1:5173/'], { op: 'open', url: 'http://127.0.0.1:5173/' }],
  [['snapshot'], { op: 'snapshot' }],
  [['snapshot', '--text'], { op: 'snapshot', asText: true }],
  [['click'], null],
  [['click', '#save'], { op: 'click', selector: '#save' }],
  [['fill', '#email'], null],
  [['fill', '', 'x'], null],
  [['fill', '#email', ''], { op: 'fill', selector: '#email', value: '' }],
  [['fill', '#email', 'a', 'b'], { op: 'fill', selector: '#email', value: 'a b' }],
  [['type', '#q'], null],
  [['type', '#q', 'hi'], { op: 'type', selector: '#q', text: 'hi' }],
  [['type', '#q', ''], { op: 'type', selector: '#q', text: '' }],
  [['press'], null],
  [['press', 'Enter'], { op: 'press', key: 'Enter' }],
  [['wait'], null],
  [['wait', '--text'], null],
  [['wait', '--text', ''], { op: 'wait', text: '' }],
  [['wait', '--text', 'Saved'], { op: 'wait', text: 'Saved' }],
  [['wait', '#a'], { op: 'wait', selector: '#a' }],
  [['wait', '#a', '--text'], { op: 'wait', selector: '#a' }],
  [['wait', '--text', 'Saved', '--timeout', '5'], { op: 'wait', timeout: 5, text: 'Saved' }],
  [['screenshot'], { op: 'screenshot' }],
  [['screenshot', '--name', ''], { op: 'screenshot' }],
  [
    ['screenshot', '--name', 'login', '--full-page', '--no-attach'],
    { op: 'screenshot', name: 'login', fullPage: true, attach: false },
  ],
  [['console'], { op: 'console' }],
  [['console', '--all'], { op: 'console', all: true }],
  [['status'], { op: 'status' }],
  [['close'], { op: 'close' }],
  [['status', '--timeout', '90'], { op: 'status', timeout: 60 }],
  [['status', '--timeout', '0'], null],
  [['status', '--timeout', '-1'], null],
  [['status', '--timeout', 'x'], null],
];

describe('aom browser: argv to params (unchanged by the typed tool)', () => {
  it.each(TABLE)('aom browser %j', async (argv, sent) => {
    const t = await cli();
    const code = await t.run(argv);
    if (sent === null) {
      expect(code).toBe(1);
      expect(t.err.join('')).toBe(USAGE);
      expect(t.rpcs).toEqual([]);
    } else {
      expect(code).toBe(0);
      expect(t.out.join('')).toBe('done\n');
      expect(t.rpcs).toEqual([{ method: 'browser', params: sent }]);
    }
  });
});

describe('browserCallParams: the checks both front ends share', () => {
  it('keeps only the fields the op uses and clamps the timeout', () => {
    expect(browserCallParams({ op: 'open', url: 'http://x/', selector: 'a', path: '/etc/passwd' })).toEqual({
      ok: true,
      params: { op: 'open', url: 'http://x/' },
    });
    expect(browserCallParams({ op: 'status', timeout: 90 })).toEqual({
      ok: true,
      params: { op: 'status', timeout: 60 },
    });
    expect(browserCallParams({ op: 'screenshot', fullPage: 'yes', attach: true, name: 3 })).toEqual({
      ok: true,
      params: { op: 'screenshot' },
    });
  });

  it('refuses an unknown op, a missing argument, a wrong type and a bad timeout with the usage text', () => {
    for (const raw of [
      {},
      { op: 'hover' },
      { op: 'toString' },
      { op: 'open' },
      { op: 'open', url: 5 },
      { op: 'fill', selector: '#a' },
      { op: 'type', selector: '#a', text: 1 },
      { op: 'press', key: '' },
      { op: 'wait' },
      { op: 'status', timeout: 0 },
      { op: 'status', timeout: 'x' },
      { op: 'status', timeout: true },
      { op: 'status', timeout: Number.NaN },
    ])
      expect(browserCallParams(raw)).toEqual({ ok: false, error: BROWSER_USAGE });
  });
});
