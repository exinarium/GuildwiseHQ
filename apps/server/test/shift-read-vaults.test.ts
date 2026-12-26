import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scopingPlan } from '../src/commands/spec-card.ts';
import {
  vaultForConversation,
  vaultForProject,
  vaultsForCard,
  vaultsForConversation,
} from '../src/commands/vaults.ts';
import { buildBaTaskShiftStart } from '../src/runner-gateway/ba-task-brief.ts';
import { shiftVault, shiftVaults } from '../src/runner-gateway/brief.ts';
import { buildQuestionShiftStart } from '../src/runner-gateway/question-brief.ts';
import { uniqueEmail } from './helpers/app.ts';
import { Browser } from './helpers/browser.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember, type Member } from './helpers/members.ts';
import { createWorld, ok, pairWorkstation, type World } from './helpers/world.ts';

/**
 * Question and BA task shifts, and project chats, read the same vaults a card shift of the project reads: the project's
 * own vault (git or local) and, on an Owner's or Admin's workstation, the organization vault. The single `vault` stays
 * the one writes go to (`vaultForProject`).
 */
let w: World;
let r: FakeRunner;
let orgId: string;
let member: Member;
let ba: { id: string };
let answerer: { id: string };
beforeAll(async () => {
  // no automatic local project vault: each test decides which vaults exist
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_PROJECT_GRAPHS: 'false' } });
  r = await w.connectRunner();
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id;
  member = await addMember(w, 'read-vaults-member');
  ba = await w.hire('Vera', 'ba', 'senior');
  answerer = await w.hire('Quinn', 'builder', 'senior');
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});

const ctx = () => w.t.app.ctx;
const db = () => w.t.app.ctx.pool;
const addVault = async (body: Record<string, unknown>) =>
  (
    await ok<any>(
      w.t.req('POST', '/api/vaults', {
        cookie: w.owner.cookie,
        body: { remoteUrl: `git@example.test:srv/${randomUUID().slice(0, 8)}.git`, ...body },
      }),
      201,
    )
  ).id as string;
/** A project vault kept on one workstation, with no remote (the automatic local vault). */
const addLocalProjectVault = async (projectId = w.projectId) => {
  const id = await addVault({ kind: 'project', projectId });
  await q(`UPDATE vaults SET storage='local', remote_url='', local_workstation_id=$2 WHERE id=$1`, [
    id,
    w.workstationId,
  ]);
  return id;
};
const reset = async () => {
  await q('DELETE FROM vaults');
  await q(`UPDATE agents SET workstation_id=$1 WHERE id = ANY($2::uuid[])`, [
    w.workstationId,
    [ba.id, answerer.id],
  ]);
};
const ids = (vs: Array<{ vaultId: string }> | undefined) => vs?.map((v) => v.vaultId);

/** The ENGA case: a project with its own local vault, on an Owner's workstation that also holds the organization vault. */
async function engaSetup() {
  await reset();
  const orgVault = await addVault({ kind: 'org' });
  const localVault = await addLocalProjectVault();
  return { orgVault, localVault };
}

async function specCardStart() {
  const card = await w.card({ title: `Draft ${randomUUID().slice(0, 4)}`, specify: false });
  const taskId = randomUUID();
  await q(
    `INSERT INTO ba_tasks (id, org_id, project_id, card_id, agent_id, kind, status, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,'spec_card','running',now(),now())`,
    [taskId, orgId, w.projectId, card.id, ba.id],
  );
  return (await buildBaTaskShiftStart(ctx(), taskId, randomUUID())) as any;
}

async function questionStart() {
  const card = await w.card({ title: `Asked ${randomUUID().slice(0, 4)}` });
  const itemId = randomUUID();
  const shiftId = randomUUID();
  await q(
    `INSERT INTO desk_items (id, org_id, project_id, card_id, kind, status, title, options, blocking, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'question','open','Tabs or spaces?','[]'::jsonb,false,now(),now())`,
    [itemId, orgId, w.projectId, card.id],
  );
  await q(
    `INSERT INTO shifts (id, org_id, agent_id, workstation_id, kind, status, runtime, model, started_at, desk_item_id)
     VALUES ($1,$2,$3,$4,'question','running','mock','mock',now(),$5)`,
    [shiftId, orgId, answerer.id, w.workstationId, itemId],
  );
  return (await buildQuestionShiftStart(ctx(), itemId, shiftId)) as any;
}

describe('the ENGA case: a local project vault and the organization vault on an Owner workstation', () => {
  it('a BA spec-card shift reads both; vault stays the write target', async () => {
    const { orgVault, localVault } = await engaSetup();
    const start = await specCardStart();
    expect(start.kind).toBe('ba_task');
    expect(start.baTask.kind).toBe('spec_card');
    const write = await vaultForProject(db(), w.projectId, w.owner.id);
    expect(write?.id).toBe(orgVault);
    expect(start.vault).toEqual({ vaultId: orgVault, kind: 'org', folder: write?.folder });
    // byte for byte what the single-vault lookup sent before, for an older runner
    expect(start.vault).toEqual(await shiftVault(ctx(), { workstation_id: w.workstationId }, w.projectId));
    expect(ids(start.vaults)).toEqual([orgVault, localVault]);
    expect(start.vaults.find((v: any) => v.vaultId === localVault).kind).toBe('project');
  });

  it('a question shift reads both', async () => {
    const { orgVault, localVault } = await engaSetup();
    const start = await questionStart();
    expect(start.kind).toBe('question');
    expect(start.vault).toMatchObject({ vaultId: orgVault, kind: 'org' });
    expect(ids(start.vaults)).toEqual([orgVault, localVault]);
  });

  it('the spec-card scoping plan still picks the BA with the vault (a reachability check)', async () => {
    await engaSetup();
    // every repository of the project is indexed, so the BA path needs a vault the BA reaches
    await q('DELETE FROM project_graphs WHERE project_id=$1', [w.projectId]);
    await q(
      `INSERT INTO project_graphs (project_id, repo_id, repo_key, org_id, status, commit_id, indexed_at, updated_at)
       SELECT r.project_id, r.id, r.id::text, p.org_id, 'indexed', $2, now(), now()
         FROM project_repos r JOIN projects p ON p.id = r.project_id
        WHERE r.project_id=$1 AND r.removed_at IS NULL`,
      [w.projectId, 'a'.repeat(40)],
    );
    const card = (await q('SELECT * FROM cards WHERE project_id=$1 LIMIT 1', [w.projectId]))[0]!;
    const graphsOn = {
      ...ctx(),
      config: { ...ctx().config, projectGraphs: { ...ctx().config.projectGraphs, enabled: true } },
    };
    try {
      expect(await scopingPlan(graphsOn, db(), card)).toEqual({ role: 'ba', vaultRequired: true });
    } finally {
      await q('DELETE FROM project_graphs WHERE project_id=$1', [w.projectId]);
    }
  });

  it('writes still resolve to the vault vaultForProject chooses (unchanged order)', async () => {
    const { orgVault } = await engaSetup();
    expect((await vaultForProject(db(), w.projectId, null))?.id).toBe(orgVault);
    expect((await vaultForProject(db(), w.projectId, w.owner.id))?.id).toBe(orgVault);
    expect((await vaultForProject(db(), w.projectId, member.id))?.kind).toBe('project');
  });
});

describe('shiftVaults: the card-shift read set', () => {
  it('a workstation user who is not an Owner or Admin gets the project vault, never the organization vault', async () => {
    const { localVault } = await engaSetup();
    const s = await shiftVaults(ctx(), { workstation_id: member.workstationId }, w.projectId);
    expect(s.vault).toMatchObject({ vaultId: localVault, kind: 'project' });
    expect(ids(s.vaults)).toEqual([localVault]);
    // the same agents moved to the member's workstation
    await q(`UPDATE agents SET workstation_id=$1 WHERE id = ANY($2::uuid[])`, [
      member.workstationId,
      [ba.id, answerer.id],
    ]);
    expect(ids((await specCardStart()).vaults)).toEqual([localVault]);
  });

  it('git-only project vault: exactly the vaultsForCard set, no duplicate', async () => {
    await reset();
    const orgVault = await addVault({ kind: 'org' });
    const prjVault = await addVault({ kind: 'project', projectId: w.projectId });
    const s = await shiftVaults(ctx(), { workstation_id: w.workstationId }, w.projectId);
    const card = await vaultsForCard(db(), w.projectId, w.owner.id);
    expect(ids(s.vaults)).toEqual(card.all.map((v) => v.id));
    expect(ids(s.vaults)).toEqual([prjVault, orgVault]);
    expect(s.vault).toMatchObject({ vaultId: prjVault });
    const start = await specCardStart();
    expect(ids(start.vaults)).toEqual([prjVault, orgVault]);
    // a non-manager: the project vault once
    expect(
      ids((await shiftVaults(ctx(), { workstation_id: member.workstationId }, w.projectId)).vaults),
    ).toEqual([prjVault]);
  });

  it('no vault at all, or no workstation: vault null and no vaults key', async () => {
    await reset();
    expect(await shiftVaults(ctx(), { workstation_id: w.workstationId }, w.projectId)).toEqual({
      vault: null,
    });
    expect(await shiftVaults(ctx(), {}, w.projectId)).toEqual({ vault: null });
    const start = await specCardStart();
    expect(start.vault).toBeNull();
    expect('vaults' in start).toBe(false);
  });

  it("never another project's own vault or another organization's vault", async () => {
    const { orgVault, localVault } = await engaSetup();
    const beta = (
      await ok<any>(
        w.t.req('POST', '/api/projects', {
          cookie: w.owner.cookie,
          body: { key: `B${randomUUID().slice(0, 3).toUpperCase()}`, name: 'Beta' },
        }),
        201,
      )
    ).project.id as string;
    const betaVault = await addVault({ kind: 'project', projectId: beta });
    const stranger = await w.t.userSession(uniqueEmail('read-vaults-stranger'));
    await ok(
      w.t.req('POST', '/api/vaults', {
        cookie: stranger.cookie,
        body: { kind: 'org', remoteUrl: 'git@example.test:stranger/org.git' },
      }),
      201,
    );
    const strangerVaults = (await q('SELECT id FROM vaults WHERE org_id=$1', [stranger.id])).map((v) => v.id);
    const s = await shiftVaults(ctx(), { workstation_id: w.workstationId }, w.projectId);
    expect(ids(s.vaults)).toEqual([orgVault, localVault]);
    expect(ids(s.vaults)).not.toContain(betaVault);
    for (const v of strangerVaults) expect(ids(s.vaults)).not.toContain(v);
    // a stranger's workstation gets nothing of this organization
    const ws = await pairWorkstation(w.t, stranger, 'stranger-box');
    expect(
      ids((await shiftVaults(ctx(), { workstation_id: ws.workstationId }, w.projectId)).vaults),
    ).not.toContain(orgVault);
  });
});

describe('project chats read the same set', () => {
  it('vaultsForConversation: both vaults for a manager; vaultForConversation is unchanged (the primary)', async () => {
    const { orgVault, localVault } = await engaSetup();
    const scope = { orgId, projectId: w.projectId, workstationId: w.workstationId };
    const v = await vaultsForConversation(db(), scope);
    expect(v.primary).toMatchObject({ vaultId: orgVault, kind: 'org' });
    expect(ids(v.all)).toEqual([orgVault, localVault]);
    expect(await vaultForConversation(db(), scope)).toEqual(v.primary);
    // a non-manager: only the project vault
    const m = await vaultsForConversation(db(), { ...scope, workstationId: member.workstationId });
    expect(ids(m.all)).toEqual([localVault]);
    // no project: the organization vault as a whole, once
    const plain = await vaultsForConversation(db(), { orgId, workstationId: w.workstationId });
    expect(plain.all).toEqual([{ vaultId: orgVault, kind: 'org' }]);
    // a project of another organization never matches
    expect(await vaultsForConversation(db(), { ...scope, orgId: randomUUID() })).toEqual({
      primary: null,
      all: [],
    });
  });

  it('chat.start of a project chat carries vault (the write target) and vaults (both)', async () => {
    const { orgVault, localVault } = await engaSetup();
    const agent = await w.hire('Reader', 'builder', 'junior');
    const b = await Browser.open(w.baseUrl, w.owner.cookie);
    await b.hello();
    const chat = (
      await ok<any>(
        w.t.req('POST', '/api/chats', {
          cookie: w.owner.cookie,
          body: { agentId: agent.id, projectId: w.projectId },
        }),
        201,
      )
    ).chat;
    b.send({ type: 'chat.send', threadId: chat.threadId, body: 'read both', clientMsgId: 'rv1' });
    const start = (await r.waitFor('chat.start', (f) => f.message === 'read both')) as any;
    expect(start.context.vault).toMatchObject({ vaultId: orgVault, kind: 'org' });
    expect(ids(start.context.vaults)).toEqual([orgVault, localVault]);
    b.close();
  });
});
