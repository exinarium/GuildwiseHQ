import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { FileAuthority } from '../src/policy/authority.ts';
import { approve, defaultCliDeps } from '../src/policy/cli.ts';
import { HeldStore, HeldVersionMismatch, heldVersion } from '../src/policy/held.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { homeTemp } from './bin-home.ts';
import { type Harness, startHarness } from './harness.ts';
import { tmp, waitUntil } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * p3 card 8 (DESIGN "Card 8"), T8a-T8c: `aom devops-outside --write <full path>` names the folders outside the box up front.
 * The runner checks each one at the ask (S2: full path, no control or bidi characters, at most 4000 characters, not an
 * existing file; never a refused folder; under the ceiling, else the local step; `grantPrecheck`). The hold shows the
 * runner's write line FIRST and "+ writes N folders" in its summary; `replay.writes` sits beside the body and is part of the
 * version (S3). Only a LOCAL yes opens them: never a passkey decision, never `devopsRequests: auto`, never an R2 replay.
 */

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const ORG = '0190a000-0000-7000-8000-000000000001';
/**
 * A ceiling root outside every temp root: each box has its own tmpfs at /tmp and the guard treats /tmp as the session's
 * own, so a root there would hide the write to the real disk this suite checks. It lives under the test root of tmp-root.ts (0700 parent,
 * owner pid file, removed after the file, swept after a killed run). Mode 0700: no box or other process reads it (the
 * runner here is scripted); it used to be 0755 for no access reason.
 */
function ceilingRoot(): string {
  return homeTemp('p3w-root-');
}

class BoxScripted extends ScriptedAdapter {
  boxMissing(): string | null {
    return null;
  }
}

type Seen = { ask?: { status: number; json: Record<string, any> } };

/**
 * A runner with the real local authority whose first (box) session asks `devops.outside` with `writes`; when the ask is
 * accepted it waits to be stopped, otherwise it reports done (the session goes on). Later sessions report done.
 */
async function asking(writes: string[], over: Record<string, unknown> = {}, root = ceilingRoot()) {
  const dir = tmp('aom-p3w-policy-');
  const store = new PolicyStore(dir);
  store.write({
    ...store.get(),
    setupDone: true,
    ceiling: { docker: false, mountRoots: [root], containerEgress: false },
    ...over,
  });
  const seen: Seen = {};
  let calls = 0;
  const adapter = new BoxScripted(async (_input: ShiftStartInput, ctl: Ctl) => {
    calls++;
    if (calls === 1) {
      seen.ask = await ctl.post('/v1/rpc', {
        method: 'devops.outside',
        params: { needs: 'write the site config', why: 'deploy', writes },
      });
      if (seen.ask.json.ok) {
        await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
        return;
      }
    }
    await ctl.post('/v1/report', {
      report: {
        kind: 'outcome',
        outcomeId: 'devops_done',
        note: 'done',
        data: { summary: 'done', commands: [] },
      },
    });
  });
  h = await startHarness(
    {},
    {
      authority: new FileAuthority(store),
      policyDir: dir,
      approvalsPollMs: 50,
      adapters: new Map([['mock', adapter]]),
    },
  );
  const agentId = uuidv7();
  store.update((p) => ({ ...p, devops: { agents: { [ORG]: agentId } } }));
  const base = makeDevopsStart({ summary: 'deploy the site', agentId }) as Record<string, any>;
  const msg = { ...base, orgId: ORG } as Record<string, any>;
  return { dir, store, adapter, harness: h, msg, seen, root };
}

const heldTask = async (env: Awaited<ReturnType<typeof asking>>) => {
  const m = await env.harness.server.waitFor('approvals.held', (x) =>
    x.items.some((i) => i.kind === 'devops.task'),
  );
  const item = m.items.find((i) => i.kind === 'devops.task');
  const rec = new HeldStore(env.dir).get(item?.id as string);
  return { item, rec };
};
const localYes = (env: { dir: string }, id: string) =>
  approve({ ...defaultCliDeps(env.dir), ask: async () => 'yes', out: () => undefined }, id);
const ended = (env: { harness: Harness }, shiftId: string) =>
  env.harness.server.waitFor('shift.ended', (m) => m.shiftId === shiftId, 60_000);

describe('p3 card 8 (a): one question for an outside write', () => {
  it('T8a: the write line comes FIRST, the summary says "+ writes 1 folder", replay.writes holds it, and a LOCAL yes opens it', async () => {
    const root = ceilingRoot();
    const g = join(root, 'site');
    const env = await asking([g], {}, root);
    env.harness.server.send('shift.start', env.msg);
    const { item, rec } = await heldTask(env);
    expect(env.seen.ask?.json.ok).toBe(true);
    expect(item?.summary).toMatch(/\+ writes 1 folder$/);
    expect(rec?.detail.startsWith(`Approving also opens for writing, for this request only:\n  ${g}\n`)).toBe(
      true,
    );
    // the helper's untrusted text comes after the runner's line
    expect(rec?.detail.indexOf('as received from the helper, untrusted')).toBeGreaterThan(
      rec?.detail.indexOf(g) ?? Number.MAX_SAFE_INTEGER,
    );
    expect(rec?.replay.writes).toEqual([g]);
    expect((rec?.replay.body as Record<string, unknown> | undefined)?.writes).toBeUndefined();
    await localYes(env, item?.id as string);
    await ended(env, env.msg.shiftId);
    expect(env.adapter.inputs).toHaveLength(2);
    expect(env.adapter.inputs[1]?.devopsBox).toBeUndefined();
    expect(env.adapter.inputs[1]?.onceWriteFolders).toEqual([g]);

    // S3: an R2 match for the same job (the identical re-dispatch) runs outside with NO write folder
    await env.harness.runner.supervisor.whenSettled(env.msg.shiftId);
    const again: Record<string, any> = { ...env.msg, shiftId: uuidv7(), claimId: uuidv7() };
    again.brief = { ...env.msg.brief, shift: { ...env.msg.brief.shift, id: again.shiftId } };
    env.harness.server.send('shift.start', again);
    await ended(env, again.shiftId);
    expect(env.adapter.inputs).toHaveLength(3);
    expect(env.adapter.inputs[2]?.devopsBox).toBeUndefined();
    expect(env.adapter.inputs[2]?.onceWriteFolders).toBeUndefined();
  }, 120_000);

  it('T8a: a passkey decision on the same item opens no write folder', async () => {
    const root = ceilingRoot();
    const env = await asking([join(root, 'site')], {}, root);
    env.harness.server.send('shift.start', env.msg);
    const { item } = await heldTask(env);
    new HeldStore(env.dir).decide(item?.id as string, 'approved', 'passkey');
    await ended(env, env.msg.shiftId);
    expect(env.adapter.inputs).toHaveLength(2);
    expect(env.adapter.inputs[1]?.onceWriteFolders).toBeUndefined();
  }, 90_000);

  it('T8a: under devopsRequests auto nothing is asked, the answer says the folders are NOT opened, and none is opened', async () => {
    const root = ceilingRoot();
    const env = await asking([join(root, 'site')], { devopsRequests: 'auto' }, root);
    env.harness.server.send('shift.start', env.msg);
    await ended(env, env.msg.shiftId);
    expect(String(env.seen.ask?.json.result?.message)).toContain('the --write folders are NOT opened');
    expect(env.adapter.inputs).toHaveLength(2);
    expect(env.adapter.inputs[1]?.devopsBox).toBeUndefined();
    expect(env.adapter.inputs[1]?.onceWriteFolders).toBeUndefined();
    expect(new HeldStore(env.dir).list()).toEqual([]);
  }, 90_000);

  it('T8a (S3): a decision on the version without the writes cannot approve the item with them', async () => {
    const root = ceilingRoot();
    const env = await asking([join(root, 'site')], {}, root);
    env.harness.server.send('shift.start', env.msg);
    const { rec } = await heldTask(env);
    if (!rec) throw new Error('no record');
    const { writes: _w, ...plain } = rec.replay;
    const without = heldVersion({ ...rec, replay: plain });
    expect(without).not.toBe(rec.version);
    expect(() => new HeldStore(env.dir).decide(rec.id, 'approved', 'local', {}, without)).toThrow(
      HeldVersionMismatch,
    );
    expect(new HeldStore(env.dir).get(rec.id)?.state).toBe('held');
  }, 90_000);

  it('T8a (S3): a newer shift of the request that asks without --write drops the writes from the held item', async () => {
    const root = ceilingRoot();
    const env = await asking([join(root, 'site')], {}, root);
    env.harness.server.send('shift.start', env.msg);
    const { rec } = await heldTask(env);
    expect(rec?.replay.writes).toHaveLength(1);
    await env.harness.runner.supervisor.whenSettled(env.msg.shiftId);
    // the next box session of the SAME request asks again, this time without --write
    const second: Record<string, any> = { ...env.msg, shiftId: uuidv7(), claimId: uuidv7() };
    second.brief = { ...env.msg.brief, shift: { ...env.msg.brief.shift, id: second.shiftId } };
    let asked = false;
    (env.adapter as unknown as { script: (i: ShiftStartInput, c: Ctl) => Promise<unknown> }).script = async (
      _i,
      ctl,
    ) => {
      asked = true;
      await ctl.post('/v1/rpc', { method: 'devops.outside', params: { needs: 'docker', why: 'compose' } });
      await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
    };
    env.harness.server.send('shift.start', second);
    await waitUntil(
      () => {
        const r = new HeldStore(env.dir).get(rec?.id as string);
        return asked && (r?.replay.body as { shiftId?: string })?.shiftId === second.shiftId;
      },
      60_000,
      'the held item now holds the newer shift',
    );
    const now = new HeldStore(env.dir).get(rec?.id as string);
    expect(now?.replay.writes).toBeUndefined();
    expect(now?.summary).not.toMatch(/writes/);
    expect(now?.detail).not.toContain('Approving also opens for writing');
  }, 120_000);

  it.each([
    ['a bidi character', (r: string) => `${r}/si‮te`, /control or direction characters/],
    ['more than 4000 characters', (r: string) => `${r}/${'a'.repeat(4001)}`, /longer than 4000/],
    ['an existing file', (r: string) => `${r}/config.yml`, /an existing file/],
    ['a ~ spelling', () => '~/site', /full path/],
  ])(
    'T8a (S2): a --write with %s is refused at the ask: ok:false, no hold',
    async (_n, path, why) => {
      const root = ceilingRoot();
      writeFileSync(join(root, 'config.yml'), 'x');
      const env = await asking([path(root)], {}, root);
      env.harness.server.send('shift.start', env.msg);
      await ended(env, env.msg.shiftId);
      expect(env.seen.ask?.json.ok).toBe(false);
      expect(String(env.seen.ask?.json.error)).toMatch(why);
      expect(new HeldStore(env.dir).list()).toEqual([]);
    },
    90_000,
  );
});

describe('p3 card 8 (b, c): never-grantable writes', () => {
  it('T8b: a --write above the ceiling raises the local "needs a change on your computer" step at the ask', async () => {
    const root = ceilingRoot();
    const beyond = `${root}-elsewhere/site`;
    const env = await asking([beyond], {}, root);
    env.harness.server.send('shift.start', env.msg);
    await ended(env, env.msg.shiftId);
    const steps = env.harness.server
      .of('approvals.held')
      .flatMap((m) => m.steps ?? [])
      .filter((s) => s.kind === 'devops.ceiling');
    expect(steps.some((s) => String(s.summary).includes(beyond))).toBe(true);
    expect(String(env.seen.ask?.json.error)).toContain('above the limit set on this computer');
  }, 90_000);

  it('T8c: a write that is only .ssh, or only beyond the ceiling, returns ok:false with no hold, and the session goes on', async () => {
    for (const target of [join(homedir(), '.ssh', 'deploy'), '/opt/elsewhere/site']) {
      const env = await asking([target]);
      env.harness.server.send('shift.start', env.msg);
      const end = await ended(env, env.msg.shiftId);
      expect(env.seen.ask?.json.ok, target).toBe(false);
      expect(String(env.seen.ask?.json.error)).toContain('Nothing to approve');
      expect(String(env.seen.ask?.json.error)).toContain('ask again without `--write`');
      // no local question at all, and the box session reported (it was not stopped)
      expect(new HeldStore(env.dir).list()).toEqual([]);
      expect(env.harness.server.of('approvals.held').every((m) => m.items.length === 0)).toBe(true);
      expect(end.outcome).toBe('reported');
      expect(env.adapter.inputs).toHaveLength(1);
      await h?.stop();
      h = undefined;
    }
  }, 120_000);
});
