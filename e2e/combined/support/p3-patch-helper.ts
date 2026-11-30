// Run with the server's tsx (`pnpm --filter @aom/server exec tsx <this file> <op> ...`) in the combined run's server
// environment (`patchHelper` in d-patch.spec.ts reads it from the running server): the p3 (1.10.1) harness cases need a
// few things no API offers to a test: a CEO notice and a CEO-filed DevOps request (the CEO's own turn is a real Claude
// turn), and what the CEO would see (its snapshot and its owner context). It writes through the server's own functions,
// so events and projections are exactly what the server writes. Prints one JSON line.

import { randomUUID } from 'node:crypto';
import { createApp } from '../../../apps/server/src/app.ts';
import { buildOwnerContext } from '../../../apps/server/src/ceo/brief.ts';
import { notifyOwner } from '../../../apps/server/src/ceo/notify.ts';
import { buildSnapshot } from '../../../apps/server/src/ceo/snapshot.ts';
import { loadCeo } from '../../../apps/server/src/ceo/state.ts';
import { createDevOpsRequestIn } from '../../../apps/server/src/commands/devops.ts';
import { loadConfig } from '../../../apps/server/src/config.ts';
import { one } from '../../../apps/server/src/db/sql.ts';
import { withAppendTx } from '../../../apps/server/src/db/tx.ts';
import { streamId } from '../../../packages/shared/src/index.ts';

const [op, ...args] = process.argv.slice(2);
const config = loadConfig();
const app = await createApp(config, { background: false });
const ctx = app.ctx;
const out = (v: unknown) => process.stdout.write(`P3HELPER ${JSON.stringify(v)}\n`);
try {
  if (op === 'approval') {
    // approval <orgId> <title>: something that needs the owner's decision on the Desk. An approval, so the CEO's own wake
    // turn only ever recommends on it (policy `approval:*`: recommend) and the owner is the one who resolves it
    const [orgId, title] = args as [string, string];
    const id = randomUUID();
    const created = {
      streamId: streamId.desk(id),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId: id,
          kind: 'approval',
          subkind: 'p3_harness_decision',
          title,
          body: title,
          pinned: true,
          blocking: false,
          askedBy: { kind: 'system' },
        },
      },
      actor: { kind: 'system', id: null },
      scope: { orgId, projectId: null, audience: 'org' },
    };
    await ctx.store.append([created as unknown as Parameters<typeof ctx.store.append>[0][number]]);
    out({ id });
  } else if (op === 'notice') {
    // notice <orgId> <urgent|needs_you> <about desk item id> <title>: `aom ceo notify --item <id>` as the CEO raises it
    const [orgId, kind, item, title] = args as [string, 'urgent' | 'needs_you', string, string];
    const r = await notifyOwner(ctx, orgId, {
      kind,
      title,
      text: title,
      deskItemId: item,
      subject: `desk:${item}`,
      once: { key: `desk:${item}:notify:${kind}`, state: 'open' },
    });
    out(r);
  } else if (op === 'view') {
    // view <orgId> <since iso>: what the CEO sees now (its snapshot's desk section and the owner context of a later turn)
    const [orgId, since] = args as [string, string];
    const ceo = await loadCeo(ctx.pool, orgId);
    if (!ceo) throw new Error('this organization has no CEO');
    const snapshot = await buildSnapshot(ctx, orgId, 'desk');
    const owner = (await buildOwnerContext(ctx, ceo, { since: new Date(since) })) ?? '';
    out({ snapshot, owner });
  } else if (op === 'ceo-devops') {
    // ceo-devops <orgId> <workstationId> <text> [<earlier request id>]: the request the CEO's `aom ceo devops [--again]`
    // files once its action passed (the --again checks themselves are the server tests' part, p3-ceo-devops-again)
    const [orgId, workstationId, text, again] = args as [string, string, string, string | undefined];
    const ceo = await one<{ id: string; name: string }>(
      ctx.pool,
      `SELECT id, name FROM agents WHERE org_id=$1 AND role_key='ceo' AND status <> 'retired' LIMIT 1`,
      [orgId],
    );
    if (!ceo) throw new Error('this organization has no CEO');
    const x = again
      ? await one<{ id: string; job_ref: string | null; summary: string }>(
          ctx.pool,
          `SELECT id, job_ref, summary FROM devops_requests WHERE id=$1 AND org_id=$2`,
          [again, orgId],
        )
      : undefined;
    if (again && !x) throw new Error(`no request ${again}`);
    const r = await withAppendTx(ctx.pool, (tx) =>
      createDevOpsRequestIn(ctx, tx, {
        workstationId,
        orgId,
        strictOrg: true,
        summary: text,
        requestedBy: { kind: 'agent', id: ceo.id, name: ceo.name },
        origin: 'ceo',
        ...(x ? { repeatOf: { id: x.id, jobRef: x.job_ref ?? x.id, summary: x.summary } } : {}),
      }),
    );
    out(r);
  } else throw new Error(`unknown op ${op}`);
} finally {
  await app.close();
}
