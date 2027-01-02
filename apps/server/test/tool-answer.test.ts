import { randomUUID } from 'node:crypto';
import { TOOL_ANSWER_FEATURE, TOOL_MANAGER_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOOL_CHECK_DEADLINE_MS, toolHoldPass, versionMatches } from '../src/bootstrap/tool-holds.ts';
import { applyToolAnswer } from '../src/commands/tool-items.ts';
import { syncWorkstationHolds } from '../src/commands/workstation-holds.ts';
import { getDeskDto } from '../src/queries/desk.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

/**
 * A tool request held on the computer (`tool.approve`): the answer given there closes the `tool` Desk item, only from the
 * computer that raised it, once; the Desk shows one item with the approve command; a hold that ended with no answer is
 * closed from what the computer reports installed.
 */
let w: World;
let r: FakeRunner;
let orgId: string;
const ctx = () => w.t.app.ctx;
const ws = () => ({ id: w.workstationId, userId: w.owner.id });
const CLI = 'sudo -u guildwise-runner -H /home/guildwise-runner/.local/bin/guildwise-runner';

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

let n = 0;
/** Raises one tool request needing the computer and returns its request id and Desk item id. */
async function raise(over: Record<string, unknown> = {}): Promise<{ requestId: string; itemId: string }> {
  n += 1;
  const requestId = randomUUID();
  r.send('tool.request', {
    requestId,
    projectId: w.projectId,
    orgId,
    toolId: `go${n}`,
    label: `Go ${n}`,
    version: '1.25',
    sizeBytes: 70_000_000,
    onList: false,
    needsPasskey: true,
    ...over,
  });
  const itemId = await until(
    async () =>
      (await q(`SELECT id FROM desk_items WHERE kind='tool' AND data->>'requestId'=$1`, [requestId]))[0]?.id,
    3000,
    'tool item',
  );
  return { requestId, itemId: itemId as string };
}
const itemOf = async (id: string): Promise<Record<string, any>> =>
  (await q(`SELECT * FROM desk_items WHERE id=$1`, [id]))[0] ?? {};
const hold = (requestId: string, id = `hold${requestId.slice(0, 8)}`) => ({
  id,
  kind: 'tool.approve',
  summary: 'install Go for the project',
  commandHash: 'b'.repeat(64),
  commandId: requestId,
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  command: `${CLI} approve ${id}`,
});

describe('the answer the computer gives', () => {
  it('the welcome announces that the server reads it', async () => {
    const welcome = r.received.find((m) => m.type === 'welcome') as { features?: string[] } | undefined;
    expect(welcome?.features).toContain(TOOL_ANSWER_FEATURE);
  });

  it('approved on the computer: acked, the item closes approved, the environment check runs, nothing is relayed', async () => {
    const { requestId, itemId } = await raise();
    const from = r.received.length;
    const id = r.send('tool.answered', { requestId, decision: 'approved', how: 'local' });
    await r.waitFor('ack', (a) => a.ackOf === id, 5000, from);
    const item = await itemOf(itemId);
    expect(item.status).toBe('answered');
    expect(item.answer_option).toBe('approved');
    expect(item.answer).toMatch(/^Approved on /);
    const resolved = await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='DeskItemResolved'`, [
      `desk-${itemId}`,
    ]);
    expect(resolved[0]?.payload.device).toBe('computer_itself');
    await new Promise((res) => setTimeout(res, 200));
    expect(
      r.received.slice(from).some((m: any) => m.type === 'command' && /^tool\./.test(m.command ?? '')),
    ).toBe(false);
  });

  it('approved with the passkey closes approved with the passkey device', async () => {
    const { requestId, itemId } = await raise();
    expect(
      await applyToolAnswer(ctx(), w.workstationId, { requestId, decision: 'approved', how: 'passkey' }),
    ).toBe('closed');
    expect((await itemOf(itemId)).answer_option).toBe('approved');
    const resolved = await q(`SELECT payload FROM events WHERE stream_id=$1 AND type='DeskItemResolved'`, [
      `desk-${itemId}`,
    ]);
    expect(resolved[0]?.payload.device).toBe('passkey');
  });

  it('refused on the computer closes the item rejected', async () => {
    const { requestId, itemId } = await raise();
    expect(
      await applyToolAnswer(ctx(), w.workstationId, { requestId, decision: 'refused', how: 'local' }),
    ).toBe('closed');
    const item = await itemOf(itemId);
    expect(item.answer_option).toBe('rejected');
    expect(item.answer).toMatch(/^Refused on /);
  });

  it('an answer from another computer is refused and the item stays open', async () => {
    const { requestId, itemId } = await raise();
    expect(
      await applyToolAnswer(ctx(), randomUUID(), { requestId, decision: 'approved', how: 'local' }),
    ).toBe('not_raiser');
    expect((await itemOf(itemId)).status).toBe('open');
  });

  it('a closed item, a repeated answer and an unknown request change nothing', async () => {
    const { requestId, itemId } = await raise();
    await ok(
      w.t.req('POST', `/api/desk/${itemId}/resolve`, {
        cookie: w.owner.cookie,
        body: { resolution: 'rejected' },
      }),
    );
    expect(
      await applyToolAnswer(ctx(), w.workstationId, { requestId, decision: 'approved', how: 'local' }),
    ).toBe('already_closed');
    expect((await itemOf(itemId)).answer_option).toBe('rejected');
    const again = await raise();
    await applyToolAnswer(ctx(), w.workstationId, {
      requestId: again.requestId,
      decision: 'refused',
      how: 'web',
    });
    expect(
      await applyToolAnswer(ctx(), w.workstationId, {
        requestId: again.requestId,
        decision: 'approved',
        how: 'local',
      }),
    ).toBe('already_closed');
    expect((await itemOf(again.itemId)).answer_option).toBe('rejected');
    const from = r.received.length;
    const id = r.send('tool.answered', { requestId: randomUUID(), decision: 'approved', how: 'local' });
    await r.waitFor('ack', (a) => a.ackOf === id, 5000, from);
  });

  it('the Desk answer still relays to the computer and refuses a tool that needs the computer', async () => {
    const { itemId } = await raise();
    const res = await w.t.req('POST', `/api/desk/${itemId}/resolve`, {
      cookie: w.owner.cookie,
      body: { resolution: 'approved' },
    });
    expect(res.status).toBe(409);
    const from = r.received.length;
    await ok(
      w.t.req('POST', `/api/desk/${itemId}/resolve`, {
        cookie: w.owner.cookie,
        body: { resolution: 'rejected' },
      }),
    );
    await r.waitFor('command', (c: any) => c.command === 'tool.decline', 5000, from);
  });
});

describe('one question, one place', () => {
  it('a tool hold whose tool item is open raises no alert; the tool item carries the hold for its owner only', async () => {
    const { requestId, itemId } = await raise();
    const other = hold(randomUUID(), 'holdother1');
    await syncWorkstationHolds(ctx(), ws(), [hold(requestId), { ...other, kind: 'devops.task' }]);
    const rows = await q(`SELECT hold_id, desk_item_id FROM workstation_holds WHERE closed_at IS NULL`);
    expect(rows.find((x) => x.hold_id === hold(requestId).id)?.desk_item_id).toBeNull();
    expect(rows.find((x) => x.hold_id === 'holdother1')?.desk_item_id).not.toBeNull();
    const dto = await getDeskDto(ctx().pool, w.owner.id, itemId, ctx().services.runners);
    expect(dto?.hold?.approveCommand).toBe(hold(requestId).command);
    expect(dto?.hold?.kind).toBe('tool.approve');
    expect(dto?.hold?.passkeyKind).toBe(true);
    // another member of the project sees the item without the computer's approve command
    const member = await w.t.createUser(`m-${randomUUID().slice(0, 8)}@example.com`, 'member');
    await w.t.addOrgMember(orgId, member, 'member');
    const theirs = await getDeskDto(ctx().pool, member, itemId, ctx().services.runners);
    expect(theirs?.hold ?? null).toBeNull();
    await syncWorkstationHolds(ctx(), ws(), []);
  });
});

describe('a hold that ended with no answer (an older computer, or expired there)', () => {
  async function ended(requestId: string, ago = 60_000) {
    await syncWorkstationHolds(ctx(), ws(), [hold(requestId)]);
    await syncWorkstationHolds(ctx(), ws(), []);
    await q(`UPDATE workstation_holds SET closed_at=$2 WHERE command_id=$1`, [
      requestId,
      new Date(Date.now() - ago),
    ]);
  }

  it('waits for an answer still on its way, then checks once and closes approved when the tool is installed', async () => {
    const { requestId, itemId } = await raise({ toolId: 'gofresh', version: '1.25' });
    await ended(requestId, 1_000);
    await toolHoldPass(ctx());
    expect(
      (await q(`SELECT tool_check_at FROM workstation_holds WHERE command_id=$1`, [requestId]))[0]
        ?.tool_check_at,
    ).toBeNull();
    await q(`UPDATE workstation_holds SET closed_at=$2 WHERE command_id=$1`, [
      requestId,
      new Date(Date.now() - 60_000),
    ]);
    await toolHoldPass(ctx());
    const checked = (
      await q(`SELECT tool_check_at FROM workstation_holds WHERE command_id=$1`, [requestId])
    )[0]?.tool_check_at;
    expect(checked).not.toBeNull();
    // still open: nothing reported yet, never approved without the tool
    await toolHoldPass(ctx());
    expect((await itemOf(itemId)).status).toBe('open');
    await q(
      `INSERT INTO workstation_tools (workstation_id, tool_id, version, label, source, project_ids, state, updated_at)
       VALUES ($1,'gofresh','1.25.5','Go','approved',$2,'installed',now())`,
      [w.workstationId, [w.projectId]],
    );
    await toolHoldPass(ctx());
    expect((await itemOf(itemId)).answer_option).toBe('approved');
  });

  it('closes as not answered on the computer after the deadline when the tool is absent', async () => {
    const { requestId, itemId } = await raise();
    await ended(requestId);
    await toolHoldPass(ctx());
    await q(`UPDATE workstation_holds SET tool_check_at=$2 WHERE command_id=$1`, [
      requestId,
      new Date(Date.now() - TOOL_CHECK_DEADLINE_MS - 1000),
    ]);
    await toolHoldPass(ctx());
    const item = await itemOf(itemId);
    expect(item.answer_option).toBe('acknowledged');
    expect(item.answer).toMatch(/^Not answered on /);
  });

  it('an answer that arrives later leaves the closed item alone', async () => {
    const { requestId, itemId } = await raise();
    await applyToolAnswer(ctx(), w.workstationId, { requestId, decision: 'refused', how: 'local' });
    await ended(requestId);
    await toolHoldPass(ctx());
    expect((await itemOf(itemId)).answer_option).toBe('rejected');
  });

  it('matches a version by its leading parts', () => {
    expect(versionMatches('1.25.5', '1.25')).toBe(true);
    expect(versionMatches('1.25', '1.25')).toBe(true);
    expect(versionMatches('1.250', '1.25')).toBe(false);
    expect(versionMatches('1.24.9', '1.25')).toBe(false);
  });
});
