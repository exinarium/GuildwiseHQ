import { describe, expect, it } from 'vitest';
import { pairForApp } from '../src/app-api/pair.ts';
import { loadIndex } from '../src/pairings.ts';
import { redactSecrets } from '../src/redact.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const TOKEN = `gwpl_${'Zq9_-'.repeat(9)}`;
const SERVER = 'https://hq.example.com';
const WS = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';

function fakeFetch(status: number, body: unknown) {
  const calls: Array<Record<string, unknown>> = [];
  const f = (async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body));
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const refused = (reason: string) =>
  fakeFetch(401, { error: { code: 'pairing_link_refused', message: 'refused', details: { reason } } });

describe('pairing the runner by a download link (app API)', () => {
  it('sends the link token, not a code, and pairs', async () => {
    const root = tmp('aom-root-');
    const { f, calls } = fakeFetch(200, { workstationId: WS, runnerToken: 'aomr_x' });
    const r = await pairForApp(root, { server: SERVER, linkToken: TOKEN, name: 'Desk' }, { fetch: f });
    expect(r).toEqual({ ok: true, detail: 'This computer is connected.' });
    expect(calls[0]).toMatchObject({ linkToken: TOKEN, name: 'Desk' });
    expect(calls[0]).not.toHaveProperty('code');
    expect(loadIndex(root).pairings).toHaveLength(1);
  });

  it.each([
    ['used', 'This download link was already used.'],
    ['expired', 'This download link is older than 30 minutes.'],
    ['unknown', 'This download link did not work.'],
  ])('a %s link answers pairing_link_refused with the reason, never the token', async (reason, detail) => {
    const { f } = refused(reason);
    const r = await pairForApp(tmp('aom-root-'), { server: SERVER, linkToken: TOKEN }, { fetch: f });
    expect(r).toEqual({ ok: false, error: 'pairing_link_refused', reason, detail });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('maps a relink refusal and the signed-runner refusal', async () => {
    const relink = fakeFetch(409, {
      error: { code: 'relink_refused', message: 'no', details: { reason: 'gone' } },
    });
    const a = await pairForApp(tmp('aom-root-'), { server: SERVER, linkToken: TOKEN }, { fetch: relink.f });
    expect(a).toMatchObject({ ok: false, error: 'relink_refused' });
    expect(a.detail).toContain('download link');
    const signed = fakeFetch(403, {
      error: { code: 'signed_runner_required', message: 'only signed runners' },
    });
    const b = await pairForApp(tmp('aom-root-'), { server: SERVER, linkToken: TOKEN }, { fetch: signed.f });
    expect(b).toMatchObject({ ok: false, error: 'signed_runner_required', detail: 'only signed runners' });
  });

  it('wants exactly one of code and link token', async () => {
    const { f, calls } = fakeFetch(200, {});
    const both = await pairForApp(
      tmp('aom-root-'),
      { server: SERVER, linkToken: TOKEN, code: 'ABCD-EFGH' },
      { fetch: f },
    );
    expect(both).toMatchObject({ ok: false, error: 'pairing_failed' });
    const none = await pairForApp(tmp('aom-root-'), { server: SERVER }, { fetch: f });
    expect(none).toMatchObject({ ok: false, error: 'pairing_failed' });
    expect(calls).toHaveLength(0);
  });

  it('the code path still sends the code and keeps its sentence', async () => {
    const { f, calls } = fakeFetch(401, {
      error: { code: 'invalid_pairing_code', message: 'invalid or expired pairing code' },
    });
    const r = await pairForApp(tmp('aom-root-'), { server: SERVER, code: 'ABCD-EFGH' }, { fetch: f });
    expect(calls[0]).toMatchObject({ code: 'ABCD-EFGH' });
    expect(r).toMatchObject({ ok: false, error: 'pairing_failed' });
    expect(r.detail).toContain('HTTP 401');
  });

  it('redacts gwpl_ tokens in free text', () => {
    expect(redactSecrets(`pairing with ${TOKEN} failed`)).not.toContain(TOKEN);
  });
});
