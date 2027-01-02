import { realpathSync } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentBoxPublicWeb } from '../src/adapters/claude-code.ts';
import { startEgressProxy } from '../src/sandbox/egress-proxy.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const ADDRESSES: Record<string, string> = {
  'public.example': '192.0.2.10',
  'lan.example': '10.0.0.5',
  'loop.example': '127.0.0.1',
  'meta.example': '169.254.169.254',
};

/** The first line of the proxy's answer to a CONNECT (empty: let through, still connecting when asked). */
async function connectAnswers(
  o: { publicWeb?: boolean; privateEndpoints?: string[] },
  targets: string[],
): Promise<string[]> {
  const socketPath = join(realpathSync(tmp('aom-pw-')), 'p.sock');
  const proxy = await startEgressProxy({
    socketPath,
    allowedHosts: [],
    ...o,
    // a documentation address stands for a public one; nothing is reached (the tunnel is dropped before it connects)
    resolve: async (h) => ADDRESSES[h] ?? '192.0.2.99',
  });
  const ask = (target: string) =>
    new Promise<string>((resolve) => {
      const c = tcpConnect(socketPath);
      let got = '';
      c.on('data', (d) => (got += d));
      c.on('close', () => resolve(got.split('\r\n')[0] ?? ''));
      c.on('error', () => resolve(got.split('\r\n')[0] ?? ''));
      c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      setTimeout(() => c.destroy(), 500);
    });
  try {
    const out: string[] = [];
    for (const t of targets) out.push(await ask(t));
    return out;
  } finally {
    await proxy.close();
  }
}

const refused = (a: string) => a.includes('403');

describe('the egress proxy in publicWeb mode', () => {
  it('reaches any host at a public address on 443 or 80, nothing else', async () => {
    const [pub443, pub80, pub22, lan, loop, meta] = await connectAnswers({ publicWeb: true }, [
      'public.example:443',
      'public.example:80',
      'public.example:22',
      'lan.example:443',
      'loop.example:443',
      'meta.example:80',
    ]);
    expect(refused(pub443 ?? '')).toBe(false);
    expect(refused(pub80 ?? '')).toBe(false);
    expect(refused(pub22 ?? '')).toBe(true);
    expect(refused(lan ?? '')).toBe(true);
    expect(refused(loop ?? '')).toBe(true);
    expect(refused(meta ?? '')).toBe(true);
  });

  it("the owner's private endpoints keep their own rule; publicWeb opens no other private address", async () => {
    const [listed, unlisted] = await connectAnswers(
      { publicWeb: true, privateEndpoints: ['lan.example:443'] },
      ['lan.example:443', 'lan.example:80'],
    );
    expect(refused(listed ?? '')).toBe(false);
    expect(refused(unlisted ?? '')).toBe(true);
  });

  it('without publicWeb: a host off the allow-list is refused as before', async () => {
    const [pub] = await connectAnswers({}, ['public.example:443']);
    expect(refused(pub ?? '')).toBe(true);
  });
});

describe('which boxed sessions get publicWeb', () => {
  it('only a role with web and without shell, whose shell runs only aom', () => {
    expect(agentBoxPublicWeb({ tools: ['web', 'edit'], aomOnlyShell: true })).toBe(true);
    expect(agentBoxPublicWeb({ tools: ['web', 'shell'], aomOnlyShell: true })).toBe(false);
    expect(agentBoxPublicWeb({ tools: ['web'], aomOnlyShell: false })).toBe(false);
    expect(agentBoxPublicWeb({ tools: ['edit'], aomOnlyShell: true })).toBe(false);
  });
});
