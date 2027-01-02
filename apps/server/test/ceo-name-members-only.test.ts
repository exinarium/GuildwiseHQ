import { describe, expect, it } from 'vitest';
import { authorizeOrder } from '../src/ceo/orders.ts';
import { createChat } from '../src/commands/chats.ts';
import type { Ctx } from '../src/context.ts';
import { HttpError } from '../src/errors.ts';

/**
 * A refusal that names the organization's CEO reaches only its members: a caller from outside the organization who
 * knows an agent or ledger entry id gets an error without the name.
 */
const CEO = 'Grace';

/** A stand-in pool: one client whose answers depend on the SQL; `role` is the caller's role in the organization. */
function fakeCtx(role: string | null, row: Record<string, unknown>): Ctx {
  const client = {
    release: () => undefined,
    query: async (sql: string) => {
      if (/ceo_settings/.test(sql)) return { rows: [{ name: CEO }] };
      if (/FROM org_members/.test(sql)) return { rows: role ? [{ role }] : [] };
      if (/FROM agents WHERE id=\$1|FROM ledger_entries WHERE id=\$1/.test(sql)) return { rows: [row] };
      return { rows: [] };
    },
  };
  return { pool: { connect: async () => client } } as unknown as Ctx;
}

const user = { id: 'u-caller' } as never;
const refusal = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  return err as HttpError;
};

describe('createChat with a DevOps engineer', () => {
  const devops = { id: 'a-devops', org_id: 'o1', is_devops: true, status: 'active' };

  it('a member is sent to the configured CEO (409 devops_via_ceo)', async () => {
    const err = await refusal(createChat(fakeCtx('member', devops), user, { agentId: devops.id } as never));
    expect(err.status).toBe(409);
    expect(err.code).toBe('devops_via_ceo');
    expect(err.message).toBe(`DevOps works through ${CEO} now: ask ${CEO}, who passes it on to DevOps`);
  });

  it('someone outside the organization gets 404 agent not found, without the name', async () => {
    const err = await refusal(createChat(fakeCtx(null, devops), user, { agentId: devops.id } as never));
    expect(err.status).toBe(404);
    expect(err.code).toBe('not_found');
    expect(err.message).toBe('agent not found');
    expect(err.message).not.toContain(CEO);
  });
});

describe('authorizeOrder by someone who is not the Owner', () => {
  const order = { id: 'l1', org_id: 'o1', scope: 'standing_order', title: 'T', body: 'B' };
  const req = { versionHash: 'x', covers: [], scope: { projectIds: null } } as never;

  it('a member is told that only the Owner can give the configured CEO full power (403)', async () => {
    const err = await refusal(authorizeOrder(fakeCtx('admin', order), user, order.id, req));
    expect(err.status).toBe(403);
    expect(err.code).toBe('forbidden');
    expect(err.message).toBe(`only the organization Owner can give ${CEO} full power on an order`);
  });

  it('someone outside the organization gets the same 403 without the name', async () => {
    const err = await refusal(authorizeOrder(fakeCtx(null, order), user, order.id, req));
    expect(err.status).toBe(403);
    expect(err.code).toBe('forbidden');
    expect(err.message).toBe('only the organization Owner can give full power on an order');
    expect(err.message).not.toContain(CEO);
  });
});
