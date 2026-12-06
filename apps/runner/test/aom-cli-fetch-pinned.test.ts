import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, renderFetchPinned, runAom } from '../src/aom/aom-cli.ts';
import { INSIDE_BOX_RPC } from '../src/devops/requests.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { type FetchBody, fetchNote, mayFetchPinned } from '../src/toolchain/pinned-fetch.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

const HASH = 'a'.repeat(64);
const OK = {
  ok: true,
  status: 'verified',
  exitCode: 0,
  file: { name: 'f.tar.xz', url: 'https://ffmpeg.org/releases/f.tar.xz', size: 12, sha256: HASH },
  verification: {
    mode: 'signature',
    format: 'openpgp',
    result: 'signature verified',
    key: { name: 'ffmpeg-release', fingerprint: 'FCF986EA15E6E293A5644F10B4322F04D67658D8' },
    signatureUrl: 'https://ffmpeg.org/releases/f.tar.xz.asc',
  },
};
const REFUSED = {
  ok: false,
  status: 'refused',
  exitCode: 5,
  reason: 'no pinned OpenPGP key may sign for https://x.test/f',
  file: { name: 'f', url: 'https://x.test/f' },
  deskHint: 'Raise a Desk question asking the owner to pin the OpenPGP key ABCD.',
};

async function setup(answer: unknown) {
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true, message: 'ok' }) as never,
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return { ok: true, result: answer } as never;
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => '',
  };
  return { run: (...argv: string[]) => runAom(argv, ctx), rpcs, out, err };
}

describe('aom fetch-pinned', () => {
  it('is listed in `aom --help` and reachable inside the DevOps box', async () => {
    const { run, out } = await setup(OK);
    await run('--help');
    expect(out.join('')).toMatch(/fetch-pinned --url/);
    expect(INSIDE_BOX_RPC.has('fetch.pinned')).toBe(true);
  });

  it('sends the flags, prints the verified hash and exits 0', async () => {
    const { run, rpcs, out } = await setup(OK);
    const code = await run(
      'fetch-pinned',
      '--url',
      OK.file.url,
      '--sig',
      OK.verification.signatureUrl,
      '--key',
      'ffmpeg-release',
      '--max-size',
      '2',
      '--timeout',
      '30',
      '--out',
      '/tmp/x/f.tar.xz',
    );
    expect(code).toBe(0);
    expect(rpcs).toEqual([
      {
        method: 'fetch.pinned',
        params: {
          url: OK.file.url,
          sig: OK.verification.signatureUrl,
          key: 'ffmpeg-release',
          out: '/tmp/x/f.tar.xz',
          maxBytes: 2 * 1024 * 1024,
          timeoutMs: 30_000,
        },
      },
    ]);
    const text = out.join('');
    expect(text).toContain(`sha256:  ${HASH}`);
    expect(text).toContain(
      'signature verified (OpenPGP, key ffmpeg-release FCF986EA15E6E293A5644F10B4322F04D67658D8)',
    );
  });

  it('--json prints the documented shape', async () => {
    const { run, out } = await setup(OK);
    expect(await run('fetch-pinned', '--url', OK.file.url, '--sig', 'https://x.test/f.asc', '--json')).toBe(
      0,
    );
    expect(JSON.parse(out.join(''))).toEqual(OK);
  });

  it('returns the distinct exit code of a refusal and prints no hash', async () => {
    const { run, out } = await setup(REFUSED);
    expect(await run('fetch-pinned', '--url', 'https://x.test/f', '--checksums', 'https://x.test/SUMS')).toBe(
      5,
    );
    const text = out.join('');
    expect(text).toMatch(/NOT VERIFIED \(refused\)/);
    expect(text).toMatch(/Desk question/);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });

  it('is a usage error without --url or with a bad number', async () => {
    const { run, err, rpcs } = await setup(OK);
    expect(await run('fetch-pinned', '--sig', 'https://x.test/f.asc')).toBe(1);
    expect(
      await run(
        'fetch-pinned',
        '--url',
        'https://x.test/f',
        '--sig',
        'https://x.test/f.asc',
        '--timeout',
        '0',
      ),
    ).toBe(1);
    expect(err.join('')).toMatch(/usage|positive/);
    expect(rpcs).toHaveLength(0);
  });

  it('is for builder and DevOps shifts only', () => {
    const msg = (kind: string, roleKey: string, isDevops?: boolean) => ({
      kind,
      agent: { roleKey, isDevops },
    });
    expect(mayFetchPinned(msg('card', 'builder'))).toBe(true);
    expect(mayFetchPinned(msg('devops', 'devops', true))).toBe(true);
    expect(mayFetchPinned(msg('card', 'tester', true))).toBe(true);
    for (const other of ['tester', 'reviewer', 'architect', 'planner'])
      expect(mayFetchPinned(msg('card', other))).toBe(false);
    expect(mayFetchPinned(msg('ceo', 'ceo'))).toBe(false);
    expect(mayFetchPinned(msg('question', 'builder'))).toBe(false);
  });

  it('the card note names the URL, the key and the hash, or the failure', () => {
    const note = fetchNote(OK as FetchBody);
    expect(note).toContain('https://ffmpeg.org/releases/f.tar.xz');
    expect(note).toContain('ffmpeg-release (FCF986EA15E6E293A5644F10B4322F04D67658D8)');
    expect(note).toContain(`sha256 ${HASH}`);
    const fail = fetchNote(REFUSED as FetchBody);
    expect(fail).toMatch(/FAILED \(refused\)/);
    expect(fail).not.toMatch(/[0-9a-f]{64}/);
  });

  it('renders a download failure without a hash', () => {
    const text = renderFetchPinned({
      ok: false,
      status: 'download_failed',
      exitCode: 4,
      reason: 'timed out after 300 s',
      file: { name: 'f', url: 'https://x.test/f' },
    });
    expect(text).toContain('NOT VERIFIED (download failed): timed out after 300 s');
  });
});

describe('aom fetch-pinned --mirror (two-source)', () => {
  const A = 'https://cdn.example.test/builds/x.zip';
  const B = 'https://storage.example.test/pub/x.zip';
  const OTHER = 'c'.repeat(64);
  const AGREE = {
    ok: true,
    status: 'sources_agree',
    exitCode: 0,
    file: { name: 'x.zip', url: A, size: 7, sha256: HASH },
    twoSource: {
      outcome: 'match',
      sources: [
        { url: A, finalUrl: A, size: 7, sha256: HASH },
        { url: B, finalUrl: B, size: 7, sha256: HASH },
      ],
    },
  };
  const DIFFER = {
    ok: false,
    status: 'verification_failed',
    exitCode: 3,
    reason: `the two sources differ: ${A} has sha256 ${HASH} (7 bytes), ${B} has sha256 ${OTHER} (8 bytes); neither digest is usable`,
    file: { name: 'x.zip', url: A },
    twoSource: {
      outcome: 'mismatch',
      sources: [
        { url: A, finalUrl: A, size: 7, sha256: HASH },
        { url: B, finalUrl: B, size: 8, sha256: OTHER },
      ],
    },
  };

  it('sends --mirror as mirror, prints the digest and both URLs and exits 0', async () => {
    const { run, rpcs, out } = await setup(AGREE);
    expect(await run('fetch-pinned', '--url', A, '--mirror', B)).toBe(0);
    expect(rpcs).toEqual([{ method: 'fetch.pinned', params: { url: A, mirror: B } }]);
    const text = out.join('');
    expect(text).toContain(`url:     ${A}`);
    expect(text).toContain(`mirror:  ${B}`);
    expect(text).toContain(`sha256:  ${HASH}`);
    expect(text).toMatch(/two sources agree/);
    expect(text).toMatch(/nothing is pinned/);
  });

  it('a mismatch shows both digests per source, no sha256 result line, and exits 3', async () => {
    const { run, out } = await setup(DIFFER);
    expect(await run('fetch-pinned', '--url', A, '--mirror', B)).toBe(3);
    const text = out.join('');
    expect(text).toMatch(/NOT VERIFIED \(verification failed\)/);
    expect(text).toContain(`mirror:  ${B}`);
    expect(text).toContain(`source:  ${A}  sha256 ${HASH}  (7 bytes)`);
    expect(text).toContain(`source:  ${B}  sha256 ${OTHER}  (8 bytes)`);
    expect(text).toMatch(/Neither digest is usable; do not pin either/);
    expect(text).not.toMatch(/sha256: {2}/);
  });

  it('a two-source refusal shows the mirror line and no hash', () => {
    const text = renderFetchPinned({
      ok: false,
      status: 'refused',
      exitCode: 5,
      reason: 'the hosts are the same',
      file: { name: 'x.zip', url: A },
      twoSource: { outcome: 'refused', sources: [{ url: A }, { url: B }] },
    });
    expect(text).toContain(`mirror:  ${B}`);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });

  it('the card note of a match and of a mismatch names both URLs, the digests and the outcome', () => {
    const agree = fetchNote(AGREE as FetchBody);
    for (const s of [A, B, HASH]) expect(agree).toContain(s);
    expect(agree).toMatch(/agree/);
    expect(agree).toMatch(/Nothing was pinned/);
    const differ = fetchNote(DIFFER as FetchBody);
    for (const s of [A, B, HASH, OTHER]) expect(differ).toContain(s);
    expect(differ).toMatch(/differ/);
  });

  it('--help describes --mirror and says it never pins', async () => {
    const { run, out } = await setup(AGREE);
    await run('--help');
    const text = out.join('');
    expect(text).toMatch(/--mirror <URL>/);
    expect(text).toMatch(/never pins/);
  });
});
