import { randomUUID } from 'node:crypto';
import { TOOL_MANAGER_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setOrgToolPolicy } from '../src/commands/tools.ts';
import { uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/** The organization's tool policy, `tool` Desk items (create, dedupe, approve, decline) and the tools report. */
let w: World;
let r: FakeRunner;
let orgId: string;
beforeAll(async () => {
  w = await createWorld();
  r = await w.connectRunner({ capabilities: [TOOL_MANAGER_CAPABILITY] });
  orgId = (await q(`SELECT org_id FROM projects WHERE id=$1`, [w.projectId]))[0]?.org_id;
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const request = (over: Record<string, unknown> = {}) => ({
  requestId: randomUUID(),
  projectId: w.projectId,
  orgId,
  toolId: 'node',
  label: 'Node.js 22',
  version: '22.23.5',
  sizeBytes: 24_000_000,
  onList: true,
  needsPasskey: false,
  ...over,
});
const deskTools = () =>
  q(
    `SELECT id, status, kind, subkind, title, body, data FROM desk_items WHERE kind='tool' ORDER BY created_at`,
  );

describe('organization tool policy', () => {
  it('defaults to the trusted list plus ask', async () => {
    const o = await ok<any>(w.t.req('GET', '/api/tools', { cookie: w.owner.cookie }));
    expect(o.policy).toBe('trusted');
    expect(o.canChange).toBe(true);
  });

  it('an owner changes it; a member cannot', async () => {
    const res = await ok<any>(
      w.t.req('PUT', '/api/tools/policy', { cookie: w.owner.cookie, body: { policy: 'ask' } }),
    );
    expect(res.policy).toBe('ask');
    const memberId = await w.t.createUser(uniqueEmail('member'), 'member');
    await w.t.addOrgMember(orgId, memberId, 'member');
    await expect(setOrgToolPolicy(w.t.app.ctx, { id: memberId } as never, orgId, 'never')).rejects.toThrow();
    expect((await ok<any>(w.t.req('GET', '/api/tools', { cookie: w.owner.cookie }))).policy).toBe('ask');
    await ok(w.t.req('PUT', '/api/tools/policy', { cookie: w.owner.cookie, body: { policy: 'trusted' } }));
  });

  it('rejects an unknown policy', async () => {
    const res = await w.t.req('PUT', '/api/tools/policy', {
      cookie: w.owner.cookie,
      body: { policy: 'always' },
    });
    expect(res.status).toBe(400);
  });
});

describe('tool Desk items', () => {
  it('creates one item per tool and project, and a repeat adds none', async () => {
    const first = request();
    r.send('tool.request', first);
    await until(async () => (await deskTools()).length === 1, 3000, 'item created');
    r.send('tool.request', request({ requestId: randomUUID() }));
    await new Promise((res) => setTimeout(res, 300));
    const items = await deskTools();
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe(`Install Node.js 22 on ${items[0]?.data.workstationName}`);
    expect(items[0]?.subkind).toBe('on_list');
    expect(items[0]?.body).toContain('From the trusted list, 24 MB.');
    expect(items[0]?.data.requestId).toBe(first.requestId);
  });

  it('approving queues tool.install for the runner', async () => {
    const item = (await deskTools())[0];
    const from = r.received.length;
    await ok(
      w.t.req('POST', `/api/desk/${item?.id}/resolve`, {
        cookie: w.owner.cookie,
        body: { resolution: 'approved' },
      }),
    );
    const cmd = await r.waitFor('command', (c) => c.command === 'tool.install', 5000, from);
    expect(cmd.payload).toEqual({ requestId: item?.data.requestId });
  });

  it('declining queues tool.decline, and an off-list item is not recommended', async () => {
    r.send('tool.request', request({ toolId: 'pnpm', label: 'pnpm', version: '10.0.0', onList: false }));
    await until(async () => (await deskTools()).length === 2, 3000, 'second item');
    const item = (await deskTools())[1];
    expect(item?.subkind).toBe('off_list');
    expect(item?.body).toContain('Not on the trusted list');
    const from = r.received.length;
    await ok(
      w.t.req('POST', `/api/desk/${item?.id}/resolve`, {
        cookie: w.owner.cookie,
        body: { resolution: 'rejected' },
      }),
    );
    const cmd = await r.waitFor('command', (c) => c.command === 'tool.decline', 5000, from);
    expect(cmd.payload).toEqual({ requestId: item?.data.requestId });
  });

  it('an item that needs the passkey cannot be approved from the Desk', async () => {
    r.send(
      'tool.request',
      request({ toolId: 'go', label: 'Go 1.25', version: '1.25.5', onList: false, needsPasskey: true }),
    );
    await until(async () => (await deskTools()).length === 3, 3000, 'third item');
    const item = (await deskTools())[2];
    const res = await w.t.req('POST', `/api/desk/${item?.id}/resolve`, {
      cookie: w.owner.cookie,
      body: { resolution: 'approved' },
    });
    expect(res.status).toBe(409);
  });

  it('shows no size when the download size is unknown (0 bytes)', async () => {
    r.send('tool.request', request({ toolId: 'java', label: 'Java 21', version: '21.0.9', sizeBytes: 0 }));
    await until(async () => (await deskTools()).length === 4, 3000, 'fourth item');
    const item = (await deskTools())[3];
    expect(item?.title).toBe(`Install Java 21 on ${item?.data.workstationName}`);
    expect(item?.body).toContain('From the trusted list.');
    expect(item?.body).not.toMatch(/MB|KB|bytes/);
  });

  it('refuses a request that names a project of another organization', async () => {
    const before = (await deskTools()).length;
    r.send('tool.request', request({ orgId: randomUUID(), toolId: 'ruby' }));
    await new Promise((res) => setTimeout(res, 300));
    expect(await deskTools()).toHaveLength(before);
  });
});

describe('a computer that does not serve the organization', () => {
  it('raises no tool item', async () => {
    const id = w.workstationId;
    const owner = (await q(`SELECT user_id FROM workstations WHERE id=$1`, [id]))[0]?.user_id;
    const served = await q(`SELECT org_id, serving FROM workstation_org_serving WHERE workstation_id=$1`, [
      id,
    ]);
    await q(`UPDATE workstation_org_serving SET serving=false WHERE workstation_id=$1`, [id]);
    await q(`UPDATE org_members SET status='removed' WHERE user_id=$1 AND org_id=$2`, [owner, orgId]);
    try {
      r.send('tool.request', request({ toolId: 'php', label: 'PHP 8.4' }));
      await new Promise((res) => setTimeout(res, 300));
      expect((await deskTools()).filter((d) => /PHP/.test(d.title))).toHaveLength(0);
    } finally {
      await q(`UPDATE org_members SET status='active' WHERE user_id=$1 AND org_id=$2`, [owner, orgId]);
      for (const s of served)
        await q(`UPDATE workstation_org_serving SET serving=$3 WHERE workstation_id=$1 AND org_id=$2`, [
          id,
          s.org_id,
          s.serving,
        ]);
    }
  });
});

describe('tools report', () => {
  it("stores the report and shows only this organization's projects", async () => {
    r.send('tools.report', {
      tools: [
        {
          toolId: 'node',
          label: 'Node.js 22',
          version: '22.23.5',
          source: 'trusted',
          projectIds: [w.projectId, randomUUID()],
          state: 'installed',
        },
        {
          toolId: 'go',
          label: 'Go 1.25',
          version: '1.25.5',
          source: 'approved',
          projectIds: [],
          state: 'failed',
          failure: { code: 'download_failed', percent: 61 },
        },
      ],
    });
    await until(async () => (await q(`SELECT 1 FROM workstation_tools`)).length === 2, 3000, 'report stored');
    const o = await ok<any>(w.t.req('GET', '/api/tools', { cookie: w.owner.cookie }));
    const tools = o.computers.find((c: any) => c.workstationId === w.workstationId).tools;
    expect(tools.find((t: any) => t.toolId === 'node').projects).toHaveLength(1);
    expect(tools.find((t: any) => t.toolId === 'go').failure).toEqual({
      code: 'download_failed',
      percent: 61,
    });
    expect(o.waiting.length).toBeGreaterThan(0);
  });

  it('keeps no URL, path or credential in what it stores', async () => {
    const rows = JSON.stringify(await q(`SELECT * FROM workstation_tools`));
    expect(rows).not.toMatch(/https?:|\/home\/|token|password/i);
  });
});
