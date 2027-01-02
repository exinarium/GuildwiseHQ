import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { q, waitFor } from '../support/db.ts';
import { ADMIN, BASE_URL, GAPPER, paths, shotPath } from '../support/env.ts';
import { addRepoRoot, pairRunner, startRunner } from '../support/runner.ts';
import { openDeskItem } from '../support/ui.ts';
import { git } from '../support/vault.ts';

// The requirement checklist gate at finalize: the reviewer records the checklist with its approval; a card whose checklist
// leaves a required item not met (or deferred without the owner's agreement) does not finish, the owner gets one Desk
// item ("<card> would finish without: ... Finish anyway, or keep it open?"); "Keep it open" sends it back to Build,
// "Finish anyway" files one linked backlog follow-up per missing item and finalizes as usual. Optional items never block.
// One user, one runner (mock runtime), project RQG on the toy repo, a builder and a reviewer, no BA: the owner finalizes
// with the button on the card page. The mock reviewer always records an all-met checklist; the cards that need another
// verdict get it written on the card before Finalize, as a reviewer that found the gap would have recorded it.
test.describe.configure({ mode: 'serial' });

const HOME = paths.runnerHome('reqgap');
let page: Page;
let api: APIRequestContext;
let projectId: string;
let repoId: string;

interface CardRow {
  id: string;
  ref: string;
  stage: string;
  status: string;
  finalize_state: string | null;
  finalize_desk_item_id: string | null;
  rework_round: number;
  requirement_checklist: { stage?: string; role?: string; items: ChecklistItem[] } | null;
  requirement_agreements: Array<{ text: string; deskItemId: string }>;
}
interface ChecklistItem {
  kind: 'requirement' | 'acceptance';
  text: string;
  class: 'required' | 'optional';
  verdict: 'met' | 'not_met' | 'deferred';
  reason: string;
  agreement?: string;
}
interface DeskRow {
  id: string;
  title: string;
  body: string;
  status: string;
  subkind: string;
  answer_option: string | null;
  data: { missing?: ChecklistItem[] };
}

const card = async (ref: string) => (await q<CardRow>('SELECT * FROM cards WHERE ref=$1', [ref]))[0];
const waitCard = async (ref: string, what: string, pred: (c: CardRow | undefined) => boolean, ms = 120_000) =>
  (await waitFor(`${ref} ${what}`, () => card(ref), pred, ms)) as CardRow;
const gapItems = (cardId: string) =>
  q<DeskRow>(
    `SELECT id, title, body, status, subkind, answer_option, data FROM desk_items
      WHERE card_id=$1 AND subkind='requirement_gap' ORDER BY created_at`,
    [cardId],
  );
const thread = async (cardId: string) =>
  (
    await q<{ body: string }>(
      'SELECT body FROM thread_messages WHERE thread_id=$1 ORDER BY created_at, event_seq',
      [cardId],
    )
  ).map((m) => m.body);
const eventTypes = async (cardId: string) =>
  (
    await q<{ type: string }>(`SELECT type FROM events WHERE payload->>'cardId'=$1 ORDER BY seq`, [cardId])
  ).map((e) => e.type);
const originMain = () => git(paths.origin, 'rev-parse', 'main').trim();

const item = (
  kind: ChecklistItem['kind'],
  text: string,
  verdict: ChecklistItem['verdict'],
  extra: Partial<ChecklistItem> = {},
): ChecklistItem => ({
  kind,
  text,
  class: 'required',
  verdict,
  reason: verdict === 'met' ? 'done in this change' : 'no owner-approved value to use',
  ...extra,
});

/** What a reviewer that found the gap records: the checklist on the card, read by the finalize gate. */
async function recordChecklist(cardId: string, items: ChecklistItem[]): Promise<void> {
  await q(`UPDATE cards SET requirement_checklist=$2::jsonb WHERE id=$1`, [
    cardId,
    JSON.stringify({ stage: 'review', role: 'reviewer', at: new Date().toISOString(), items }),
  ]);
}

async function createCard(title: string, fields: Record<string, unknown>, mock?: Record<string, string[]>) {
  const res = await api.post('/api/cards', {
    data: {
      projectId,
      title,
      cardType: 'feature',
      repoId,
      completionAction: 'merge',
      fields: {
        context: 'The toy project pins its browser downloads.',
        affectedAreas: 'index.js',
        constraints: 'Do not invent values the owner has to approve.',
        testPlan: 'Run the tests',
        ...fields,
        ...(mock ? { mock } : {}),
      },
      specify: true,
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).card as { id: string; ref: string };
}

/** Reviewed (the reviewer recorded its checklist), then waiting in Finalize for the owner (no BA on this team). */
async function reviewedAtFinalize(ref: string): Promise<CardRow> {
  const reviewed = await waitCard(
    ref,
    'reviewed with a checklist',
    (c) =>
      !!c &&
      ['test', 'finalize'].includes(c.stage) &&
      c.requirement_checklist?.role === 'reviewer' &&
      c.status !== 'running',
    180_000,
  );
  if (reviewed.stage !== 'finalize' || reviewed.status !== 'queued') {
    const move = await api.post(`/api/cards/${reviewed.id}/move`, {
      data: { toStage: 'finalize', reason: 'tested elsewhere in this spec' },
    });
    expect(move.ok(), await move.text()).toBeTruthy();
  }
  return waitCard(ref, 'queued in Finalize', (c) => c?.stage === 'finalize' && c.status === 'queued', 30_000);
}

async function pressFinalize(ref: string): Promise<void> {
  await page.goto(`/cards/${ref}`);
  const panel = page.getByTestId('finalize-panel');
  await expect(panel.getByTestId('finalize-plain-action')).toContainText('straight into main');
  await panel.getByTestId('finalize-button').click();
}

test.beforeAll(async ({ browser }) => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, GAPPER);
  api = await apiAs(GAPPER.email, GAPPER.password);
  page = await (await browser.newContext({ storageState: await api.storageState() })).newPage();
});

test('setup: a paired mock runner, project RQG on the toy repo, a builder and a reviewer', async () => {
  const code = (await (await api.post('/api/workstations/pairing-codes', { data: {} })).json())
    .code as string;
  pairRunner(BASE_URL, code, 'Gap Box', HOME);
  addRepoRoot(paths.repoRoot, HOME);
  startRunner({ AOM_MOCK_STEP_MS: '200' }, HOME);
  const ws = await waitFor(
    'runner connected',
    async () =>
      (await (await api.get('/api/workstations')).json()).workstations as Array<{
        id: string;
        connected: boolean;
      }>,
    (w) => w[0]?.connected === true,
    30_000,
  );
  const workstationId = ws[0]?.id as string;
  const proj = await api.post('/api/projects', { data: { key: 'RQG', name: 'Requirement gap project' } });
  expect(proj.status(), await proj.text()).toBe(201);
  projectId = (await proj.json()).project.id;
  // Manual QA after Finalize is on for real projects; this spec runs cards to Done, so it is off here.
  expect((await api.put(`/api/projects/${projectId}/manual-qa`, { data: { enabled: false } })).status()).toBe(
    200,
  );
  const add = await api.post(`/api/projects/${projectId}/repos`, {
    data: { name: 'toy', remoteUrl: paths.origin, workingBranch: 'main' },
  });
  expect(add.status(), await add.text()).toBe(201);
  repoId = (await add.json()).repos[0].id;
  await waitFor(
    'the workstation holds the toy repo',
    async () => (await (await api.get('/api/workstations')).json()).workstations[0].repos.length,
    (n) => n === 1,
    30_000,
  );
  for (const [name, roleKey, seniority] of [
    ['Gil', 'builder', 'senior'],
    ['Ria', 'reviewer', 'senior'],
  ] as const) {
    const hire = await api.post('/api/agents', {
      data: { name, roleKey, seniority, workstationId, projectId, runtime: 'mock' },
    });
    expect(hire.status(), `${name}: ${await hire.text()}`).toBe(201);
  }
});

test('every item met: the reviewer records the checklist and the card finalizes exactly as before, with no Desk item', async () => {
  const c = await createCard('All met', {
    requirements: 'Pin the linux64 digest.',
    acceptanceCriteria: ['The linux64 digest is pinned'],
  });
  const at = await reviewedAtFinalize(c.ref);
  // the reviewer's approval carried the checklist, stored on the card
  expect(at.requirement_checklist).toMatchObject({ stage: 'review', role: 'reviewer' });
  expect(at.requirement_checklist?.items.every((i) => i.verdict === 'met')).toBe(true);
  const before = originMain();
  await pressFinalize(c.ref);
  await waitCard(c.ref, 'done', (x) => x?.status === 'done');
  expect(originMain()).not.toBe(before);
  expect(git(paths.origin, 'show', `main:.guildwise-mock/${c.ref}.txt`)).toBeTruthy();
  expect(await gapItems(c.id)).toHaveLength(0);
  expect(await q('SELECT 1 FROM desk_items WHERE card_id=$1 AND kind=$2', [c.id, 'approval'])).toHaveLength(
    0,
  );
  const types = await eventTypes(c.id);
  expect(types).toContain('FinalizeRequested');
  expect(types).toContain('CardFinalized');
  for (const t of ['RequirementGapRaised', 'RequirementGapAccepted', 'RequirementGapKeptOpen'])
    expect(types).not.toContain(t);
  // the same thread text as before the gate existed
  expect(await thread(c.id)).toContain(`Finalize (merge) requested by ${GAPPER.name}.`);
  expect(await q('SELECT 1 FROM backlog_items WHERE source_card_id=$1', [c.id])).toHaveLength(0);
});

test('only an optional ("if possible") item is not met: the card finalizes as today, no Desk item, no follow-up', async () => {
  const c = await createCard('Optional unmet', {
    requirements: 'Pin the linux64 digest. Pin the mac digest if possible.',
    acceptanceCriteria: ['The linux64 digest is pinned'],
  });
  const at = await reviewedAtFinalize(c.ref);
  await recordChecklist(at.id, [
    item('requirement', 'Pin the linux64 digest', 'met'),
    item('requirement', 'Pin the mac digest if possible', 'not_met', { class: 'optional' }),
    item('acceptance', 'The linux64 digest is pinned', 'met'),
  ]);
  await pressFinalize(c.ref);
  await waitCard(c.ref, 'done', (x) => x?.status === 'done');
  expect(await gapItems(c.id)).toHaveLength(0);
  expect(await eventTypes(c.id)).not.toContain('RequirementGapRaised');
  expect(await q('SELECT 1 FROM backlog_items WHERE source_card_id=$1', [c.id])).toHaveLength(0);
});

let gapRef = '';
let gapId = '';
const LINUX = 'Pin the linux64 digest';
const LINUX_AC = 'The linux64 digest is pinned';

test('a required item not met: Finalize is refused, the card waits, and the owner gets one Desk item listing all missing items', async () => {
  const c = await createCard('Pin the digests', {
    requirements: `${LINUX} (linux64 is required). Pin the mac digest if possible.`,
    acceptanceCriteria: [LINUX_AC],
  });
  gapRef = c.ref;
  gapId = c.id;
  const at = await reviewedAtFinalize(c.ref);
  await recordChecklist(at.id, [
    item('requirement', LINUX, 'not_met'),
    item('requirement', 'Pin the mac digest if possible', 'not_met', { class: 'optional' }),
    item('acceptance', LINUX_AC, 'not_met'),
  ]);
  const before = originMain();
  await pressFinalize(c.ref);
  const held = await waitCard(
    c.ref,
    'held for the owner',
    (x) => x?.status === 'waiting' && x.finalize_state === 'awaiting_approval',
    30_000,
  );
  const items = await gapItems(c.id);
  expect(items).toHaveLength(1);
  const title = `${c.ref} would finish without: ${LINUX}; ${LINUX_AC}. Finish anyway, or keep it open?`;
  expect(items[0]).toMatchObject({ status: 'open', title });
  expect(held.finalize_desk_item_id).toBe(items[0]?.id);
  // the optional item is not part of it
  expect(items[0]?.body).not.toContain('mac digest');
  expect(items[0]?.data.missing?.map((m) => m.text)).toEqual([LINUX, LINUX_AC]);
  // not merged, not done, no runner merge requested
  expect(originMain()).toBe(before);
  const types = await eventTypes(c.id);
  expect(types).toContain('RequirementGapRaised');
  expect(types).not.toContain('FinalizeRequested');
  expect(types).not.toContain('CardFinalized');
  expect(await thread(c.id)).toContain(`${title} The decision is on the Desk.`);

  // the card page says it waits on the desk
  await page.reload();
  await expect(page.getByTestId('finalize-panel')).toHaveAttribute('data-state', 'awaiting_approval');
  await expect(page.getByTestId('finalize-state').getByRole('link', { name: 'desk' })).toHaveAttribute(
    'href',
    `/desk#desk-item-${items[0]?.id}`,
  );

  // the Desk shows it with the two decisions and no Dismiss
  await page.goto('/desk');
  const el = await openDeskItem(page, title);
  await expect(el).toBeVisible();
  await expect(el.getByTestId('desk-kind')).toContainText('Requirement gap');
  await expect(el).toContainText(`[requirement] ${LINUX}: not met, no owner-approved value to use`);
  await expect(el).toContainText(`[acceptance criterion] ${LINUX_AC}: not met`);
  await expect(el.getByTestId('desk-approve')).toHaveText('Finish anyway');
  await expect(el.getByRole('button', { name: 'Keep it open', exact: true })).toBeVisible();
  await expect(el.getByRole('button', { name: /^dismiss/i })).toHaveCount(0);
  await page.screenshot({ path: shotPath('requirement-gap-desk.png'), fullPage: true });
  // the API refuses a dismissal: the owner has to decide
  const dismiss = await api.post(`/api/desk/${items[0]?.id}/resolve`, { data: { resolution: 'dismissed' } });
  expect(dismiss.status()).toBe(400);
  expect((await gapItems(c.id))[0]?.status).toBe('open');
});

test('finalize again on the held card: refused while it waits, and after a manager move it is held on the same item (no second one)', async () => {
  const first = (await gapItems(gapId))[0] as DeskRow;
  // while it waits on the desk, the button path is refused
  const retry = await api.post(`/api/cards/${gapId}/finalize`, { data: { action: 'merge' } });
  expect(retry.status()).toBe(409);
  expect(await gapItems(gapId)).toHaveLength(1);

  // the manager moves it back to Finalize and presses Finalize again: held again on the same open item
  const move = await api.post(`/api/cards/${gapId}/move`, {
    data: { toStage: 'finalize', reason: 'try again' },
  });
  expect(move.ok(), await move.text()).toBeTruthy();
  await waitCard(
    gapRef,
    'queued in Finalize',
    (c) => c?.stage === 'finalize' && c.status === 'queued',
    30_000,
  );
  const again = await api.post(`/api/cards/${gapId}/finalize`, { data: { action: 'merge' } });
  expect(again.status(), await again.text()).toBe(200);
  expect(await again.json()).toMatchObject({ state: 'awaiting_approval', deskItemId: first.id });
  const items = await gapItems(gapId);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: first.id, status: 'open', title: first.title });
  expect((await card(gapRef))?.finalize_desk_item_id).toBe(first.id);

  // moved again, with a rework that misses two long items: the same item is rewritten, its title stays within bounds
  const longA = `${'Pin the linux64 digest from the verified release manifest '.repeat(3)}`.trim();
  const longB = `${'Record the checksum source and the date in the pins file '.repeat(2)}`.trim();
  await recordChecklist(gapId, [
    item('requirement', longA, 'not_met'),
    item('acceptance', longB, 'deferred'),
  ]);
  const move2 = await api.post(`/api/cards/${gapId}/move`, {
    data: { toStage: 'finalize', reason: 'try again' },
  });
  expect(move2.ok(), await move2.text()).toBeTruthy();
  await waitCard(
    gapRef,
    'queued in Finalize',
    (c) => c?.stage === 'finalize' && c.status === 'queued',
    30_000,
  );
  const third = await api.post(`/api/cards/${gapId}/finalize`, { data: { action: 'merge' } });
  expect(third.status(), await third.text()).toBe(200);
  expect(await third.json()).toMatchObject({ state: 'awaiting_approval', deskItemId: first.id });
  const rewritten = await gapItems(gapId);
  expect(rewritten).toHaveLength(1);
  expect(rewritten[0]?.id).toBe(first.id);
  expect(rewritten[0]?.title.length).toBeLessThanOrEqual(280);
  expect(rewritten[0]?.title).toMatch(new RegExp(`^${gapRef} would finish without: `));
  expect(rewritten[0]?.data.missing?.map((m) => m.text)).toEqual([longA, longB]);
  expect(rewritten[0]?.body).toContain(longA);
  expect(rewritten[0]?.body).toContain(`${longB}: deferred`);
  expect(
    (await thread(gapId)).some((b) => b.includes('The open decision on the Desk now lists these.')),
  ).toBe(true);
  // one Desk item on the open desk for this card
  const desk = (await (await api.get('/api/desk')).json()).items as Array<{ id: string; subkind: string }>;
  expect(desk.filter((d) => d.subkind === 'requirement_gap')).toHaveLength(1);
});

test('"Keep it open" on the Desk: the card is not finalized, goes back to Build, and the decision is on its thread', async () => {
  const held = (await gapItems(gapId))[0] as DeskRow;
  const before = await card(gapRef);
  const main = originMain();
  await page.goto('/desk');
  const el = await openDeskItem(page, held.title);
  await el.getByRole('button', { name: 'Keep it open', exact: true }).click();
  await expect(el).toHaveCount(0);
  const back = await waitCard(gapRef, 'back in Build', (c) => c?.stage === 'build', 30_000);
  expect(back.rework_round).toBe((before?.rework_round ?? 0) + 1);
  expect(back.finalize_state).toBeNull();
  expect((await gapItems(gapId))[0]).toMatchObject({ status: 'answered', answer_option: 'rejected' });
  expect(await eventTypes(gapId)).toContain('RequirementGapKeptOpen');
  expect(await eventTypes(gapId)).not.toContain('CardFinalized');
  expect(originMain()).toBe(main);
  expect(
    (await thread(gapId)).some(
      (b) =>
        b.startsWith(`${GAPPER.name} kept ${gapRef} open: ${held.title}`) && b.endsWith('back in Build.'),
    ),
  ).toBe(true);
  expect(await q('SELECT 1 FROM backlog_items WHERE source_card_id=$1', [gapId])).toHaveLength(0);
});

test('"Finish anyway" on the Desk: agreement recorded, one linked follow-up per missing item, and the card finalizes as usual', async () => {
  // the rework comes back through review (the reviewer records its checklist again) and still misses the digest
  const at = await reviewedAtFinalize(gapRef);
  expect(at.rework_round).toBeGreaterThanOrEqual(1);
  await recordChecklist(gapId, [
    item('requirement', LINUX, 'not_met'),
    item('requirement', 'Pin the mac digest if possible', 'not_met', { class: 'optional' }),
    item('acceptance', LINUX_AC, 'deferred'),
  ]);
  const before = originMain();
  await pressFinalize(gapRef);
  await waitCard(gapRef, 'held for the owner', (x) => x?.finalize_state === 'awaiting_approval', 30_000);
  const items = await gapItems(gapId);
  // the kept-open item is closed; this is a new one, and the only open one
  expect(items.filter((i) => i.status === 'open')).toHaveLength(1);
  const open = items.find((i) => i.status === 'open') as DeskRow;
  expect(open.title).toBe(
    `${gapRef} would finish without: ${LINUX}; ${LINUX_AC}. Finish anyway, or keep it open?`,
  );

  await page.goto('/desk');
  const el = await openDeskItem(page, open.title);
  await el.getByTestId('desk-approve').click();
  await expect(el).toHaveCount(0);
  await waitCard(gapRef, 'done', (c) => c?.status === 'done', 120_000);
  // merged the usual way
  expect(originMain()).not.toBe(before);
  expect(git(paths.origin, 'show', `main:.guildwise-mock/${gapRef}.txt`)).toBeTruthy();
  const types = await eventTypes(gapId);
  const acc = types.lastIndexOf('RequirementGapAccepted');
  expect(acc).toBeGreaterThan(-1);
  expect(types.indexOf('FinalizeRequested', acc)).toBeGreaterThan(acc);
  expect(types.indexOf('CardFinalized', acc)).toBeGreaterThan(acc);
  // the owner's agreement is on the card
  const done = await card(gapRef);
  expect(done?.requirement_agreements.map((a) => a.text).sort()).toEqual(
    [LINUX.toLowerCase(), LINUX_AC.toLowerCase()].sort(),
  );
  expect((await gapItems(gapId)).find((i) => i.id === open.id)).toMatchObject({
    status: 'answered',
    answer_option: 'approved',
  });

  // one backlog follow-up per missing required item (not for the optional one), linked to the card
  const backlog = (await (await api.get(`/api/projects/${projectId}/backlog`)).json()).items as Array<{
    id: string;
    title: string;
    description: string;
    tags: string[];
    source: { kind: string; cardRef?: string | null };
  }>;
  const followUps = backlog.filter((b) => b.title.startsWith(`Follow-up to ${gapRef}:`));
  expect(followUps.map((f) => f.title).sort()).toEqual(
    [`Follow-up to ${gapRef}: ${LINUX}`, `Follow-up to ${gapRef}: ${LINUX_AC}`].sort(),
  );
  for (const f of followUps) {
    expect(f.source).toMatchObject({ kind: 'owner', cardRef: gapRef });
    expect(f.tags).toContain('follow-up');
    expect(f.description).toContain('Reason given at finalize: no owner-approved value to use');
  }
  expect(await q('SELECT 1 FROM backlog_items WHERE source_card_id=$1', [gapId])).toHaveLength(2);
  const accepted = (
    await q<{ payload: { items: Array<{ backlogItemId: string }> } }>(
      `SELECT payload FROM events WHERE type='RequirementGapAccepted' AND payload->>'cardId'=$1`,
      [gapId],
    )
  )[0];
  expect(accepted?.payload.items.map((i) => i.backlogItemId).sort()).toEqual(
    followUps.map((f) => f.id).sort(),
  );
  expect(
    (await thread(gapId)).some((b) =>
      b.startsWith(`${GAPPER.name} chose to finish ${gapRef} anyway. Follow-ups on the backlog:`),
    ),
  ).toBe(true);

  // visible from the card ...
  await page.goto(`/cards/${gapRef}`);
  const section = page.getByRole('region', { name: 'Follow-ups' });
  await expect(section).toBeVisible();
  await expect(section.getByRole('link')).toHaveCount(2);
  await expect(section).toContainText(`Follow-up to ${gapRef}: ${LINUX}`);
  await expect(section).toContainText(`filed from ${gapRef}`);
  await page.screenshot({ path: shotPath('requirement-gap-follow-ups.png'), fullPage: true });
  // ... and from the backlog
  await page.goto('/p/RQG/backlog');
  await expect(page.getByText(`Follow-up to ${gapRef}: ${LINUX}`, { exact: true })).toBeVisible();
});

test('a required item deferred without the owner agreement is refused; deferred with a recorded agreement it does not block', async () => {
  // the builder asks the owner (a question on the Desk) and the owner answers: that answer is the agreement
  const c = await createCard(
    'Deferred digest',
    { requirements: `${LINUX}.`, acceptanceCriteria: [LINUX_AC] },
    { build: ['question', 'ok'] },
  );
  const blocked = await waitCard(c.ref, 'blocked on the question', (x) => x?.status === 'blocked', 120_000);
  const question = (
    await q<{ id: string }>(`SELECT id FROM desk_items WHERE card_id=$1 AND kind='question'`, [blocked.id])
  )[0] as { id: string };
  const answered = await api.post(`/api/desk/${question.id}/answer`, { data: { answer: 'yes' } });
  expect(answered.ok(), await answered.text()).toBeTruthy();
  await reviewedAtFinalize(c.ref);

  // deferred, no agreement: refused, one Desk item
  await recordChecklist(c.id, [item('requirement', LINUX, 'deferred'), item('acceptance', LINUX_AC, 'met')]);
  await pressFinalize(c.ref);
  await waitCard(c.ref, 'held for the owner', (x) => x?.finalize_state === 'awaiting_approval', 30_000);
  const held = await gapItems(c.id);
  expect(held).toHaveLength(1);
  expect(held[0]?.title).toBe(`${c.ref} would finish without: ${LINUX}. Finish anyway, or keep it open?`);
  expect(held[0]?.body).toContain(`${LINUX}: deferred`);

  // deferred with a made-up agreement id: still refused (held on the same item)
  const move = await api.post(`/api/cards/${c.id}/move`, { data: { toStage: 'finalize', reason: 'retry' } });
  expect(move.ok(), await move.text()).toBeTruthy();
  await waitCard(
    c.ref,
    'queued in Finalize',
    (x) => x?.stage === 'finalize' && x.status === 'queued',
    30_000,
  );
  await recordChecklist(c.id, [
    item('requirement', LINUX, 'deferred', { agreement: '00000000-0000-4000-8000-000000000000' }),
    item('acceptance', LINUX_AC, 'met'),
  ]);
  const fake = await api.post(`/api/cards/${c.id}/finalize`, { data: { action: 'merge' } });
  expect(fake.status(), await fake.text()).toBe(200);
  expect(await fake.json()).toMatchObject({ state: 'awaiting_approval', deskItemId: held[0]?.id });

  // deferred with the owner's answered question as the agreement: not blocked, finalizes as usual
  const move2 = await api.post(`/api/cards/${c.id}/move`, { data: { toStage: 'finalize', reason: 'retry' } });
  expect(move2.ok(), await move2.text()).toBeTruthy();
  await waitCard(
    c.ref,
    'queued in Finalize',
    (x) => x?.stage === 'finalize' && x.status === 'queued',
    30_000,
  );
  await recordChecklist(c.id, [
    item('requirement', LINUX, 'deferred', { agreement: question.id }),
    item('acceptance', LINUX_AC, 'met'),
  ]);
  const before = originMain();
  await pressFinalize(c.ref);
  await waitCard(c.ref, 'done', (x) => x?.status === 'done', 120_000);
  expect(originMain()).not.toBe(before);
  expect(await q('SELECT 1 FROM backlog_items WHERE source_card_id=$1', [c.id])).toHaveLength(0);
  // the earlier gap item holds no card any more: it is not on the open desk
  const desk = (await (await api.get('/api/desk')).json()).items as Array<{ id: string }>;
  expect(desk.map((d) => d.id)).not.toContain(held[0]?.id);
});

test('an item the CEO annotated stays in Waiting on you (computer and phone) and "Go with Ada\'s recommendation" finishes the card', async () => {
  const c = await createCard('Pin the digests, annotated', {
    requirements: `${LINUX} (linux64 is required).`,
    acceptanceCriteria: [LINUX_AC],
  });
  const at = await reviewedAtFinalize(c.ref);
  await recordChecklist(at.id, [
    item('requirement', LINUX, 'not_met'),
    item('acceptance', LINUX_AC, 'not_met'),
  ]);
  const before = originMain();
  await pressFinalize(c.ref);
  await waitCard(c.ref, 'held for the owner', (x) => x?.finalize_state === 'awaiting_approval', 30_000);
  const open = (await gapItems(c.id)).find((i) => i.status === 'open') as DeskRow;
  expect(open).toBeTruthy();

  // the CEO annotates the open item: her action, her recommendation, and the decision block the old code wrote with it
  const org = (await q<{ org_id: string }>('SELECT org_id FROM cards WHERE id=$1', [c.id]))[0]?.org_id;
  const actionId = (await q<{ id: string }>('SELECT gen_random_uuid() AS id'))[0]?.id;
  await q(
    `INSERT INTO ceo_actions (id, org_id, class, action, mode, status, subject_kind, subject_id, reason, confidence, idem_key, created_at, event_seq)
     VALUES ($1,$2,'desk.triage','annotate','recommended','recommended','desk',$3,'Only a nit is left.',0.8,$4,now(),1)`,
    [actionId, org, open.id, `e2e-${actionId}`],
  );
  await q(
    `UPDATE desk_items SET ceo_action_id=$2, ceo_recommendation=$3::jsonb,
       data = COALESCE(data,'{}'::jsonb) || $4::jsonb WHERE id=$1`,
    [
      open.id,
      actionId,
      JSON.stringify({
        actionId,
        option: null,
        text: 'Finish anyway',
        reason: 'Only a nit is left.',
        confidence: 0.8,
      }),
      JSON.stringify({
        ceoDecision: { question: 'q', decision: 'Annotated', reason: 'r', questionItemId: open.id },
      }),
    ],
  );

  // the API lists it as waiting on the owner, with the recommendation mapped to a choice
  const listed = ((await (await api.get('/api/desk')).json()).items as Array<any>).find(
    (i) => i.id === open.id,
  );
  expect(listed, 'annotated item is on the open Desk').toBeTruthy();
  expect(listed.ceoDecision).toBeUndefined();
  expect(listed.ceo.recommendation.choice).toBe('approved');

  for (const size of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await page.goto('/desk');
    const waiting = page.getByRole('list', { name: 'Waiting on you items' });
    await expect(waiting).toBeVisible();
    await expect(waiting).toContainText(`${c.ref} would finish without`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/desk');
  const el = await openDeskItem(page, open.title);
  await expect(el).toContainText('Finish anyway');
  await expect(el).toContainText('Only a nit is left.');
  await expect(el.getByTestId('desk-approve')).toHaveText('Finish anyway');
  await expect(el.getByRole('button', { name: 'Keep it open', exact: true })).toBeVisible();
  await page.screenshot({ path: shotPath('requirement-gap-annotated.png'), fullPage: true });
  await el.getByTestId('desk-go-with-ada').click();
  await expect(el).toHaveCount(0);
  await waitCard(c.ref, 'done', (x) => x?.status === 'done', 120_000);
  expect(originMain()).not.toBe(before);
  expect((await gapItems(c.id)).find((i) => i.id === open.id)).toMatchObject({
    status: 'answered',
    answer_option: 'approved',
  });
  expect((await eventTypes(c.id)).includes('RequirementGapAccepted')).toBe(true);
});
