import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAIL_TAG, MAILPIT_API, runEmail } from './env.ts';
import { mailbox } from './mail.ts';

interface Msg {
  ID: string;
  To: { Address: string }[];
  Subject: string;
  Text: string;
}

/**
 * A fake Mailpit with the behaviour the helpers rely on: `to:` is a substring match (like Mailpit's LIKE '%term%'),
 * `start`/`limit` paging, and DELETE /api/v1/messages with an empty or missing IDs list deletes ALL messages.
 */
function fakeMailpit(initial: Omit<Msg, 'ID'>[]) {
  let n = 0;
  const store: Msg[] = initial.map((m) => ({ ...m, ID: `m${++n}` }));
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname + url.search, body });
    if (url.pathname === '/api/v1/search') {
      const query = url.searchParams.get('query') ?? '';
      assert.ok(query.startsWith('to:'), `unexpected query ${query}`);
      const term = query.slice(3).toLowerCase();
      if (method === 'DELETE') {
        for (let i = store.length - 1; i >= 0; i--)
          if (JSON.stringify(store[i]!.To).toLowerCase().includes(term)) store.splice(i, 1);
        return reply('ok');
      }
      const hits = store.filter((m) => JSON.stringify(m.To).toLowerCase().includes(term)).reverse();
      const start = Number(url.searchParams.get('start') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const page = hits.slice(start, start + limit).map(({ Text: _t, ...s }) => s);
      return reply({ messages: page, messages_count: hits.length });
    }
    const one = url.pathname.match(/^\/api\/v1\/message\/(.+)$/);
    if (one && method === 'GET') {
      const m = store.find((x) => x.ID === decodeURIComponent(one[1]!));
      return m ? reply({ Text: m.Text }) : reply({ error: 'not found' }, 404);
    }
    if (url.pathname === '/api/v1/messages' && method === 'DELETE') {
      const ids: string[] = body?.IDs ?? [];
      if (ids.length === 0)
        store.splice(0, store.length); // Mailpit: no IDs = delete everything
      else for (const id of ids) store.splice(store.findIndex((m) => m.ID === id) >>> 0, 1);
      return reply('ok');
    }
    return reply({ error: 'no route' }, 404);
  }) as typeof fetch;
  return { store, calls, fetch: fetchImpl };
}

const msg = (to: string, subject: string, text: string) => ({
  To: [{ Address: to }],
  Subject: subject,
  Text: text,
});
const A = { api: 'http://mailpit.test', tag: 'a1', baseUrl: 'http://localhost:4321', port: 4321 };
const B = { api: 'http://mailpit.test', tag: 'b2', baseUrl: 'http://localhost:43210', port: 43210 };

function twoRuns() {
  const mp = fakeMailpit([
    msg('member+a1@e2e.test', 'Sign in A', 'http://localhost:4321/login?t=a'),
    msg('member+b2@e2e.test', 'Sign in B', 'http://localhost:43210/login?t=b'),
    msg('member@e2e.test', 'Sign in old', 'http://localhost:4601/login?t=old'),
    msg('xmember+a1@e2e.test', 'Sign in X', 'http://localhost:4321/login?t=x'),
    msg('member+a1@e2e.test', 'Invitation A', 'http://localhost:4321/invite?t=a2'),
    msg('member+b2@e2e.test', 'Invitation B', 'http://localhost:43210/invite?t=b2'),
    msg('sam@demo.local', 'Invited A', 'Join: http://localhost:4321/invite?t=sa'),
    msg('sam@demo.local', 'Invited B', 'Join: http://localhost:43210/invite?t=sb'),
    msg('sam@demo.local', 'No link', 'Hello Sam, no link here'),
  ]);
  return { mp, a: mailbox({ ...A, fetch: mp.fetch }), b: mailbox({ ...B, fetch: mp.fetch }) };
}
const subjects = (mp: { store: Msg[] }) => mp.store.map((m) => m.Subject).sort();

test('deleteMailFor in run A removes only its own messages to that address', async () => {
  const { mp, a } = twoRuns();
  await a.deleteMailFor('member+a1@e2e.test');
  assert.deepEqual(
    subjects(mp),
    ['Invitation B', 'Invited A', 'Invited B', 'No link', 'Sign in B', 'Sign in X', 'Sign in old'].sort(),
  );
  const del = mp.calls.filter((c) => c.method === 'DELETE');
  assert.equal(del.length, 1);
  assert.equal(del[0]!.path, '/api/v1/messages');
  assert.deepEqual((del[0]!.body as { IDs: string[] }).IDs.sort(), ['m1', 'm5']);
});

test('the read helpers of each run return only that run’s mail', async () => {
  const { a, b } = twoRuns();
  assert.deepEqual(
    (await a.runMail('member+a1@e2e.test')).map((m) => m.subject),
    ['Invitation A', 'Sign in A'],
  );
  assert.deepEqual(
    (await b.runMail('member+b2@e2e.test')).map((m) => m.subject),
    ['Invitation B', 'Sign in B'],
  );
  assert.equal((await a.waitForMail('member+a1@e2e.test', 0)).subject, 'Invitation A');
  assert.equal((await b.waitForMail('member+b2@e2e.test', 0)).subject, 'Invitation B');
  assert.equal(
    (await a.waitForMailMatching('member+a1@e2e.test', /sign in/i, 0)).text,
    'http://localhost:4321/login?t=a',
  );
  assert.equal(
    (await b.waitForMailMatching('member+b2@e2e.test', /sign in/i, 0)).text,
    'http://localhost:43210/login?t=b',
  );
  // run A cannot read run B's address as its own: it is neither tagged for A nor a display address
  await assert.rejects(a.runMail('member+b2@e2e.test'), /shared between runs/);
});

test('display addresses are origin scoped with a port boundary', async () => {
  const { mp, a, b } = twoRuns();
  assert.deepEqual(
    (await a.runMail('sam@demo.local')).map((m) => m.subject),
    ['Invited A'],
  );
  assert.deepEqual(
    (await b.runMail('sam@demo.local')).map((m) => m.subject),
    ['Invited B'],
  );
  assert.equal((await a.waitForMail('Sam@Demo.local', 0)).subject, 'Invited A');
  await a.deleteMailFor('sam@demo.local');
  assert.ok(subjects(mp).includes('Invited B'));
  assert.ok(subjects(mp).includes('No link'));
  assert.ok(!subjects(mp).includes('Invited A'));
});

test('deleteMailFor with nothing to delete sends no DELETE (empty IDs would delete all mail)', async () => {
  const { mp, a } = twoRuns();
  const before = mp.store.length;
  await a.deleteMailFor('nobody+a1@e2e.test');
  await a.deleteMailFor('nobody@demo.local');
  assert.equal(mp.calls.filter((c) => c.method === 'DELETE').length, 0);
  assert.equal(mp.store.length, before);
});

test('an untagged @e2e.test address is refused by every helper', async () => {
  const { mp, a } = twoRuns();
  await assert.rejects(
    a.deleteMailFor('member@e2e.test'),
    /member@e2e\.test is shared between runs: use runEmail\('member'\)/,
  );
  await assert.rejects(a.waitForMail('member@e2e.test', 0), /shared between runs/);
  await assert.rejects(a.waitForMailMatching('member@e2e.test', /x/, 0), /shared between runs/);
  await assert.rejects(a.runMail('member@e2e.test'), /shared between runs/);
  assert.equal(mp.calls.length, 0);
});

test('waitForMail times out when the run has no mail', async () => {
  const { a } = twoRuns();
  await assert.rejects(a.waitForMail('other+a1@e2e.test', 0), /no mail for other\+a1@e2e\.test within 0 ms/);
});

test('the search query encodes the plus of a tagged address', async () => {
  const { mp, a } = twoRuns();
  await a.runMail('member+a1@e2e.test');
  assert.ok(mp.calls[0]!.path.includes('to%3Amember%2Ba1%40e2e.test'), mp.calls[0]!.path);
});

test('reads page through more results than one search page', async () => {
  const many = Array.from({ length: 450 }, (_, i) =>
    msg('bulk+a1@e2e.test', `n${i}`, 'http://localhost:4321/x'),
  );
  const mp = fakeMailpit(many);
  const a = mailbox({ ...A, fetch: mp.fetch });
  assert.equal((await a.runMail('bulk+a1@e2e.test')).length, 450);
  await a.deleteMailFor('bulk+a1@e2e.test');
  assert.equal(mp.store.length, 0);
});

test('runEmail gives this run’s tagged address', () => {
  assert.match(MAIL_TAG, /^[a-z0-9]{1,24}$/);
  assert.match(runEmail('member'), /^member\+[a-z0-9]+@e2e\.test$/);
  assert.equal(runEmail('Direct-1', 'Client.Example'), `direct-1+${MAIL_TAG}@client.example`);
});

// Optional live check against the real Mailpit (AOM_E2E_MAIL_LIVE=1): two runs, one shared Mailpit.
test('live: run A deletes and reads only its own mail in Mailpit', {
  skip: process.env.AOM_E2E_MAIL_LIVE !== '1',
}, async (t) => {
  const tagA = `la${Date.now().toString(36)}`;
  const tagB = `lb${Date.now().toString(36)}`;
  const send = async (to: string, subject: string, text: string) => {
    const res = await fetch(`${MAILPIT_API}/api/v1/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        From: { Email: 'e2e@e2e.test' },
        To: [{ Email: to }],
        Subject: subject,
        Text: text,
      }),
    });
    return res.status;
  };
  if ((await send(`member+${tagA}@e2e.test`, 'Live A', 'http://localhost:4321/a')) === 404) {
    t.skip('this Mailpit has no send API');
    return;
  }
  await send(`member+${tagB}@e2e.test`, 'Live B', 'http://localhost:43210/b');
  const a = mailbox({ ...A, api: MAILPIT_API, tag: tagA });
  const b = mailbox({ ...B, api: MAILPIT_API, tag: tagB });
  assert.equal((await a.waitForMail(`member+${tagA}@e2e.test`, 5_000)).subject, 'Live A');
  await a.deleteMailFor(`member+${tagA}@e2e.test`);
  assert.deepEqual(await a.runMail(`member+${tagA}@e2e.test`), []);
  assert.deepEqual(
    (await b.runMail(`member+${tagB}@e2e.test`)).map((m) => m.subject),
    ['Live B'],
  );
  await b.deleteMailFor(`member+${tagB}@e2e.test`);
});
