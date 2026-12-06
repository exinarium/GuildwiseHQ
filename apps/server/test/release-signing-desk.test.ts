import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withAppendTx } from '../src/db/tx.ts';
import { appendReleaseFailure } from '../src/release/ship.ts';
import { reconcileTargetItems } from '../src/release/signing-desk.ts';
import { keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import {
  type DeliveryWorld,
  deliveryWorld,
  mergeLanded,
  parseFixture,
  setWeekday,
} from './helpers/delivery.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { resealSessions } from './helpers/sessions.ts';
import { ok, until } from './helpers/world.ts';

/**
 * Release signing per deploy target (R30): a target with `signing.required` deploys only a shipped release whose runner,
 * packaged for that target with its public key, carries a signature by that target's key. Signatures come from the
 * workstation that holds the key (a held `release.sign`) or are uploaded after an offline signing, and the server verifies
 * each one against the target's public key and the packaged bytes before it counts. Only the public halves of the W0 test
 * key fixtures are read here, with signatures W0 made beforehand.
 */
const FIX = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'runner',
  'test',
  'fixtures',
  'minisign',
);
const fixture = (name: string) => readFileSync(join(FIX, name), 'utf8');
const TEST_PUB = fixture('test.pub'); // key id 8399E5B65A3876B0
const OTHER_PUB = fixture('other.pub'); // key id F0D6288B1CBE00A7
const MANIFEST = fixture('manifest.json');
const SIG = fixture('manifest.json.minisig'); // by test.key over MANIFEST
const OTHER_SIG = fixture('manifest.json.other.minisig'); // by other.key over MANIFEST
const TAMPERED = `${MANIFEST}\n`; // another file, so another sha256
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const TEST_KEY_ID = '8399E5B65A3876B0';

const COMMIT = 'abc1234def5678abc1234def5678abc1234def56';
const COMMIT2 = 'fed9876cba5432fed9876cba5432fed9876cba54';
const COMMIT3 = '0123456789abcdef0123456789abcdef01234567';
const COMMIT4 = '1111111111111111111111111111111111111111';
let d: DeliveryWorld;
let r: FakeRunner;
let REPO_URL: string;

beforeAll(async () => {
  d = await deliveryWorld();
  r = await d.w.connectRunner({ capabilities: ['ceo:1', 'delivery:1'] });
  await keepOnline(d.w);
  await setWeekday(d);
  await mergeLanded(d, COMMIT); // the commit the tests deploy was really merged
  REPO_URL = (await q('SELECT remote_url_normalized FROM project_repos WHERE id=$1', [d.w.repoId]))[0]!
    .remote_url_normalized;
  expect(REPO_URL).toBeTruthy();
  const o = await d.observe(parseFixture(), { commit: '9999999aaaaaaa' });
  await ok(d.approve(o.hash));
  await ok(
    d.w.t.req('PUT', `/api/projects/${d.w.projectId}/delivery/mode`, {
      cookie: d.w.owner.cookie,
      body: { mode: 'recipe' },
    }),
  );
});
afterAll(async () => {
  r.close();
  await d.w.t.close();
  await closeAdminPool();
});

const call = (method: string, url: string, body?: unknown, cookie = d.w.owner.cookie) =>
  d.w.t.req(method, url, {
    cookie,
    headers: { 'x-aom-org': d.orgId },
    ...(body === undefined ? {} : { body }),
  });
const freshStepUp = async () => {
  await q('UPDATE auth_sessions SET second_factor_at=$2 WHERE user_id=$1', [d.w.owner.id, d.w.t.clock.now()]);
  await resealSessions(d.w.t.app.ctx, d.w.owner.id);
};
const base = () => `/api/projects/${d.w.projectId}/release-signing`;
const target = () => d.targets.local;
const cmds = (name: string) => r.of('command').filter((c) => c.command === name);
const setSigning = async (signing: Record<string, unknown> | null) => {
  await freshStepUp();
  return ok(call('PUT', `/api/deploy-targets/${target()}/signing`, { signing }));
};
const ship = async (commit: string, version: string) => {
  const id = randomUUID();
  await q(
    `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, commit_sha, created_at, updated_at)
     SELECT $1, org_id, id, $3, $4, 'v' || $4, current_date, '{}'::jsonb, 'committed', $5, now(), now() FROM projects WHERE id=$2`,
    [id, d.w.projectId, d.w.repoId, version, commit],
  );
  return id;
};
const packageFor = async (commit: string) => {
  const before = cmds('release.prepare').length;
  await ok(call('POST', `${base()}/prepare`, { targetId: target(), commit }), 202);
  await until(
    async () => cmds('release.prepare').length === before + 1,
    4000,
    'release.prepare reached the runner',
  );
};
const prepared = (releaseId: string, version: string, manifest = MANIFEST) =>
  r.send('release.artefact.prepared', {
    releaseId,
    targetId: target(),
    artefactSha256: sha(manifest),
    version,
    manifest,
  });
/** Packages a release and waits until the server recorded the artefact. */
const packaged = async (releaseId: string, commit: string, version: string) => {
  await packageFor(commit);
  prepared(releaseId, version);
  await until(
    async () =>
      (await q('SELECT 1 FROM release_artefacts WHERE release_id=$1 AND target_id=$2', [releaseId, target()]))
        .length === 1,
    4000,
    'artefact recorded',
  );
};
const items = (releaseId: string) =>
  q('SELECT * FROM desk_items WHERE subject_key=$1 ORDER BY created_at', [
    `release_signature:${target()}:${releaseId}`,
  ]);
const openItems = async (releaseId: string) => (await items(releaseId)).filter((i) => i.status === 'open');
const upload = (releaseId: string, minisig: string) =>
  call('POST', `${base()}/signature`, { releaseId, targetId: target(), minisig });

let rel1: string;
let rel2: string;
let rel3: string;

describe('the Desk item of a release that waits for its signature', () => {
  it('a release that is packaged opens exactly one item for the Owner, with the title and the link data', async () => {
    await setSigning({ required: true, publicKey: TEST_PUB });
    rel1 = await ship(COMMIT, '1.10.0');
    await packaged(rel1, COMMIT, '1.10.0');
    const open = await openItems(rel1);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      kind: 'alert',
      title: 'Sign release 1.10.0 for p5-local on your Mac',
      subkind: 'release_signature',
    });
    expect(open[0]!.data).toMatchObject({
      releaseId: rel1,
      targetId: target(),
      version: '1.10.0',
      commit: COMMIT,
    });
    // packaged again (a new report): still one open item
    await packageFor(COMMIT);
    prepared(rel1, '1.10.0');
    await new Promise((res) => setTimeout(res, 300));
    expect(await openItems(rel1)).toHaveLength(1);
    expect(await items(rel1)).toHaveLength(1);
  });

  it('the Desk list gives the item with what the web app needs to open the release sheet', async () => {
    const list = await ok<any>(call('GET', '/api/desk'));
    const item = list.items.find((i: any) => i.subkind === 'release_signature');
    expect(item).toBeTruthy();
    expect(item.data).toMatchObject({ releaseId: rel1, targetName: 'p5-local', commit: COMMIT });
    expect(item.data.projectKey).toBeTruthy();
  });

  it('a signature by the wrong key is refused and the item stays open; a valid one resolves it', async () => {
    const wrong = await upload(rel1, OTHER_SIG);
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.code).toBe('signature_wrong_key');
    expect(await openItems(rel1)).toHaveLength(1);
    await ok(upload(rel1, SIG));
    expect(await openItems(rel1)).toHaveLength(0);
    expect((await items(rel1))[0]).toMatchObject({ status: 'answered' });
  });

  it('a newer release for the same target replaces the older one', async () => {
    rel2 = await ship(COMMIT2, '1.10.1');
    await packaged(rel2, COMMIT2, '1.10.1');
    expect(await openItems(rel2)).toHaveLength(1);
    rel3 = await ship(COMMIT3, '1.10.2');
    await packaged(rel3, COMMIT3, '1.10.2');
    expect(await openItems(rel3)).toHaveLength(1);
    expect(await openItems(rel2)).toHaveLength(0);
    expect((await items(rel2))[0]).toMatchObject({ status: 'dismissed' });
  });

  it('a release that failed closes its item', async () => {
    const [row] = await q('SELECT * FROM release_ships WHERE id=$1', [rel3]);
    await withAppendTx(d.w.t.app.ctx.pool, (tx) =>
      appendReleaseFailure(d.w.t.app.ctx, tx, row!, 'publish', 'it broke', false),
    );
    expect(await openItems(rel3)).toHaveLength(0);
    expect((await items(rel3))[0]).toMatchObject({ status: 'dismissed' });
  });

  it('a new key, or signing turned off, closes the open item', async () => {
    const rel = await ship(COMMIT4, '1.10.3');
    await packaged(rel, COMMIT4, '1.10.3');
    expect(await openItems(rel)).toHaveLength(1);
    await setSigning({ required: true, publicKey: OTHER_PUB });
    expect(await openItems(rel)).toHaveLength(0);
    await setSigning({ required: true, publicKey: TEST_PUB });
    await packaged(rel, COMMIT4, '1.10.3');
    expect(await openItems(rel)).toHaveLength(1);
    await setSigning({ required: false, publicKey: TEST_PUB });
    expect(await openItems(rel)).toHaveLength(0);
  });

  it('autoSign asks the packaging workstation to sign; the item opens only when that fails', async () => {
    const c = '2222222222222222222222222222222222222222';
    await setSigning({ required: true, publicKey: TEST_PUB, autoSign: true });
    const rel = await ship(c, '1.10.4');
    const signs = cmds('release.sign').length;
    await packaged(rel, c, '1.10.4');
    await until(async () => cmds('release.sign').length === signs + 1, 4000, 'release.sign queued at once');
    expect(await openItems(rel)).toHaveLength(0);
    r.send('command.result', {
      commandId: cmds('release.sign')[signs]!.commandId,
      ok: false,
      error: 'denied',
    });
    await until(
      async () => (await openItems(rel)).length === 1,
      4000,
      'the item opens after the failed sign',
    );
    // a request without autoSign stores none
    const plain = await setSigning({ required: true, publicKey: TEST_PUB });
    expect(plain.signing).not.toHaveProperty('autoSign');
  });

  it('turning autoSign on keeps an open item while no sign request is live, and an expired sign opens one', async () => {
    const c = '6666666666666666666666666666666666666666';
    await setSigning({ required: true, publicKey: TEST_PUB });
    const rel = await ship(c, '1.10.7');
    await packaged(rel, c, '1.10.7');
    expect(await openItems(rel)).toHaveLength(1);
    // toggle on: nothing was queued for this release, so the item must stay
    await setSigning({ required: true, publicKey: TEST_PUB, autoSign: true });
    expect(await openItems(rel)).toHaveLength(1);
    // a sign request that expired unanswered does not count as live
    await q(
      `UPDATE runner_commands SET expires_at = now() - interval '1 hour'
        WHERE type='release.sign' AND payload->>'releaseId'=$1`,
      [rel],
    );
    await withAppendTx(d.w.t.app.ctx.pool, (tx) => reconcileTargetItems(d.w.t.app.ctx, tx, target()));
    expect(await openItems(rel)).toHaveLength(1);
    await setSigning({ required: true, publicKey: TEST_PUB });
  });

  const expireSigns = (rel: string) =>
    q(
      `UPDATE runner_commands SET expires_at = now() - interval '1 hour'
        WHERE type='release.sign' AND payload->>'releaseId'=$1 AND status IN ('pending','sent')`,
      [rel],
    );
  const autoSigned = async (c: string, version: string) => {
    await setSigning({ required: true, publicKey: TEST_PUB, autoSign: true });
    const rel = await ship(c, version);
    const signs = cmds('release.sign').length;
    await packaged(rel, c, version);
    await until(async () => cmds('release.sign').length === signs + 1, 4000, 'release.sign queued');
    return rel;
  };

  it('a live sign request holds the item back, also across a status read', async () => {
    const c = '7777777777777777777777777777777777777777';
    const rel = await autoSigned(c, '1.10.8');
    await ok(call('GET', `${base()}?env=local&commit=${c}`));
    expect(await openItems(rel)).toHaveLength(0);
    expect(await items(rel)).toHaveLength(0);
    await setSigning({ required: true, publicKey: TEST_PUB });
  });

  it('an expired sign request opens the item on the next status read, once', async () => {
    const c = '8888888888888888888888888888888888888888';
    const rel = await autoSigned(c, '1.10.9');
    await expireSigns(rel);
    const first = await ok(call('GET', `${base()}?env=local&commit=${c}`));
    expect(first.targets[0]).toMatchObject({ state: 'sign_failed' });
    expect(await openItems(rel)).toHaveLength(1);
    await ok(call('GET', `${base()}?env=local&commit=${c}`));
    expect(await openItems(rel)).toHaveLength(1);
    expect(await items(rel)).toHaveLength(1);
    await setSigning({ required: true, publicKey: TEST_PUB });
  });

  it('an expired sign request is closed and reconciled when the sign route asks again; never a duplicate item', async () => {
    const c = '9999999999999999999999999999999999999999';
    const rel = await autoSigned(c, '1.10.10');
    await expireSigns(rel);
    const signs = cmds('release.sign').length;
    await ok(call('POST', `${base()}/sign`, { releaseId: rel, targetId: target() }), 202);
    // the expired request was finalised as failed, and a new one is queued
    const rows = await q(
      `SELECT status, last_error FROM runner_commands WHERE type='release.sign' AND payload->>'releaseId'=$1 ORDER BY created_at`,
      [rel],
    );
    expect(rows[0]).toMatchObject({ status: 'failed' });
    expect(String(rows[0]!.last_error)).toContain('expired');
    await until(async () => cmds('release.sign').length === signs + 1, 4000, 'a new release.sign queued');
    // the reconcile ran in between, and the new live request holds the item back or leaves it: never two
    expect((await items(rel)).map((i) => i.status)).toEqual(['open']);
    await setSigning({ required: true, publicKey: TEST_PUB });
  });

  it('a tagged release is packaged at its tag: the payload names the tag and the tagged commit', async () => {
    const c = '4444444444444444444444444444444444444444';
    const tagSha = '5555555555555555555555555555555555555555';
    const rel = await ship(c, '1.10.6');
    await q(`UPDATE release_ships SET status='tagged', tag_name='v1.10.6', tag_sha=$2 WHERE id=$1`, [
      rel,
      tagSha,
    ]);
    const before = cmds('release.prepare').length;
    await ok(call('POST', `${base()}/prepare`, { targetId: target(), commit: c }), 202);
    await until(
      async () => cmds('release.prepare').length === before + 1,
      4000,
      'release.prepare reached the runner',
    );
    expect(cmds('release.prepare')[before]!.payload).toMatchObject({
      releaseId: rel,
      commit: tagSha,
      tag: 'v1.10.6',
      tagCommit: tagSha,
    });
  });

  it('removing the target closes its items', async () => {
    const c = '3333333333333333333333333333333333333333';
    const rel = await ship(c, '1.10.5');
    await packaged(rel, c, '1.10.5');
    expect(await openItems(rel)).toHaveLength(1);
    // the delete route is refused while a recipe environment uses the target (409), so the removal is applied directly and the
    // reconcile that `removeDeployTarget` runs after `DeployTargetRemoved` is called as it calls it
    await q('UPDATE deploy_targets SET removed_at=now() WHERE id=$1', [target()]);
    await withAppendTx(d.w.t.app.ctx.pool, (tx) => reconcileTargetItems(d.w.t.app.ctx, tx, target()));
    expect(await openItems(rel)).toHaveLength(0);
  });
});
