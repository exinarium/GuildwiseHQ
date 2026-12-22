import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { type APIRequestContext, expect, type Page, request, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, BASE_URL, DATABASE_URL, ROOT, runEmail } from '../support/env.ts';
import { deleteMailFor, waitForMail } from '../support/mail.ts';
import { seedE2eAccounts } from '../support/seed.ts';
import { freshTotp } from '../support/totp.ts';

/**
 * Involvement levels, stored with the CEO policy (GW2-07 sections 1, 2, 5, 6 and 7.1): a new organization (started from a
 * platform invitation) starts at Check-ins, an existing one keeps its behaviour (no block, Hands-on), the owner reads and
 * changes the level and the per-kind switches through the CEO policy API (loosening needs a confirmation, a reset keeps
 * the block, a non-owner is refused), the effective policy follows the level and the switches, and the always-yours keys
 * are never delegated. Own platform administrator, owners and an Admin; needs only the shared stack.
 */
test.describe.configure({ mode: 'serial' });

const SA = {
  email: 'involvesa@e2e.test',
  name: 'E2E Involve Platform',
  password: 'involvesa-password-12345',
};
const NEW_OWNER = {
  email: runEmail('involvenew'),
  name: 'E2E Involve New',
  password: 'involvenew-password-12345',
  org: 'Involve Newco',
};
const OLD_OWNER = {
  email: 'involveold@e2e.test',
  name: 'E2E Involve Old',
  password: 'involveold-password-12345',
};
const ORG_ADMIN = {
  email: runEmail('involveadm'),
  name: 'E2E Involve Admin',
  password: 'involveadm-password-12345',
};
const hdr = { Origin: BASE_URL };

const ALWAYS_YOURS = ['production_deploy', 'release_publish', 'mass_cancel', 'devops_destructive'];
const KINDS = [
  'design_approval',
  'finish_without',
  'budget_extension',
  'environment_problem',
  'card_cancel',
  'hiring',
  'devops_outside',
  'recipe_approval',
  'release_test',
  'release_production',
  'sensitive_code',
];
const CHECK_INS_ADA = [
  'finish_without',
  'budget_extension',
  'environment_problem',
  'card_cancel',
  'devops_outside',
  'recipe_approval',
  'release_test',
];

let newOwner: APIRequestContext;
let oldOwner: APIRequestContext;
let orgAdmin: APIRequestContext;
let newOrgId: string;
let page: Page;

type PolicyResponse = {
  policy: any;
  defaults: any;
  canEdit: boolean;
  involvement: {
    level: string;
    kinds: Record<string, string>;
    handSet: string[];
    goWithRecommendations: boolean;
  };
  effective: any;
};

const getPolicy = async (as: APIRequestContext): Promise<PolicyResponse> => {
  const res = await as.get('/api/ceo/policy');
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as PolicyResponse;
};
const putPolicy = (as: APIRequestContext, policy: unknown, confirmDelegation?: boolean) =>
  as.put('/api/ceo/policy', {
    data: { policy, ...(confirmDelegation ? { confirmDelegation: true } : {}) },
    headers: hdr,
  });
const policyEvents = (orgId: string) =>
  q<{ payload: any }>(
    `SELECT payload FROM events WHERE type='CeoPolicyChanged' AND payload->>'orgId'=$1 ORDER BY seq`,
    [orgId],
  );
const storedPolicy = async (orgId: string) =>
  (
    await q<{ policy: any; policy_version: number }>(
      'SELECT policy, policy_version FROM ceo_settings WHERE org_id=$1',
      [orgId],
    )
  )[0];

test.beforeAll(async ({ browser }) => {
  // a platform administrator of this spec (two-factor set up here), so the spec does not depend on the platform spec
  await seedE2eAccounts([{ ...SA, role: 'platform' }], { appDir: join(ROOT, 'apps') });
  const saCtx = await browser.newContext();
  const sp = await saCtx.newPage();
  await sp.goto('/login');
  await sp.getByLabel('Email').fill(SA.email);
  await sp.getByLabel('Password').fill(SA.password);
  await sp.getByRole('button', { name: 'Sign in', exact: true }).click();
  await sp.getByLabel('Your password').fill(SA.password);
  await sp.getByRole('button', { name: 'Continue' }).click();
  const secret = (await sp.locator('code').first().innerText()).trim();
  await sp.getByTestId('totp-code').fill(await freshTotp(secret));
  await sp.getByRole('button', { name: 'Turn on two-factor login' }).click();
  await sp.getByLabel('I saved my recovery codes somewhere safe').check();
  await sp.getByRole('button', { name: 'Done' }).click();
  await expect(sp).toHaveURL(/\/platform/);

  // a new organization, started from a platform invitation (the path that gives the new-organization default)
  await deleteMailFor(NEW_OWNER.email);
  const inv = await saCtx.request.post('/api/platform/invitations', {
    data: { email: NEW_OWNER.email, proposedOrgName: NEW_OWNER.org },
    headers: hdr,
  });
  expect(inv.status(), await inv.text()).toBe(201);
  const mail = await waitForMail(NEW_OWNER.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1];
  expect(token, mail.text).toBeTruthy();
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: hdr });
  const acc = await anon.post(`/api/invitations/${token}/accept`, {
    data: { displayName: NEW_OWNER.name, password: NEW_OWNER.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);
  await anon.dispose();
  await saCtx.close();
  newOwner = await apiAs(NEW_OWNER.email, NEW_OWNER.password);
  newOrgId = (await (await newOwner.get('/api/org')).json()).id as string;

  // an organization made the way existing ones were (no involvement block), with its built-in CEO
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  await inviteAndAccept(admin, OLD_OWNER);
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  oldOwner = await apiAs(OLD_OWNER.email, OLD_OWNER.password);
  await admin.dispose();

  page = await (
    await browser.newContext({
      storageState: await newOwner.storageState(),
      viewport: { width: 1280, height: 900 },
    })
  ).newPage();
});
test.afterAll(async () => {
  await pool.end();
});

test('a new organization starts at Check-ins: stored with the CEO policy, the effective policy hands Ada the Check-ins kinds', async () => {
  const r = await getPolicy(newOwner);
  expect(r.canEdit).toBe(true);
  expect(r.involvement.level).toBe('check_ins');
  expect(r.involvement.goWithRecommendations).toBe(false);
  expect(r.involvement.handSet).toEqual([]);
  expect(Object.keys(r.involvement.kinds).sort()).toEqual([...KINDS].sort());
  for (const k of KINDS) expect(r.involvement.kinds[k], k).toBe(CHECK_INS_ADA.includes(k) ? 'ada' : 'owner');
  // one source of truth: the block is in the stored CEO policy itself
  expect(r.policy.involvement.level).toBe('check_ins');
  const row = await storedPolicy(newOrgId);
  expect(row?.policy.involvement.level).toBe('check_ins');

  // the effective policy: DevOps outside a card, cancelling and approval steps are Ada's; hiring stays the owner's
  expect(r.effective.classes['devops.approve'].mode).toBe('decide');
  expect(r.effective.classes['card.cancel'].mode).toBe('decide');
  expect(r.effective.classes['card.approve_step'].mode).toBe('decide');
  expect(r.effective.classes['agent.retire'].mode).toBe('recommend');
  expect(r.effective.delegated).toContain('finalize_merge');
  expect(r.effective.delegated).toContain('completion_action');
  expect(r.effective.delegated).not.toContain('outbound');
  for (const k of ALWAYS_YOURS) expect(r.effective.delegated, k).not.toContain(k);
  // the stored policy stays the owner's own text: the overlay does not write into it
  expect(r.policy.classes['devops.approve']?.mode).not.toBe('decide');
});

test('an existing organization keeps its behaviour: no involvement block, read as Hands-on, the effective policy is the stored one', async () => {
  const r = await getPolicy(oldOwner);
  expect(r.policy.involvement).toBeUndefined();
  expect(r.involvement.level).toBe('hands_on');
  for (const k of KINDS) expect(r.involvement.kinds[k], k).toBe('owner');
  expect(r.effective).toEqual(r.policy);
  // a plain save of the policy by an existing organization adds no block and asks no confirmation
  const put = await putPolicy(oldOwner, r.policy);
  expect(put.status(), await put.text()).toBe(200);
  const after = await getPolicy(oldOwner);
  expect(after.policy.involvement).toBeUndefined();
  expect(after.involvement.level).toBe('hands_on');
});

test('moving to Hands-off needs the confirmation; without it nothing is saved (409 involvement_unconfirmed)', async () => {
  const before = await getPolicy(newOwner);
  const v0 = (await storedPolicy(newOrgId))?.policy_version as number;
  const events0 = (await policyEvents(newOrgId)).length;
  const next = { ...before.policy, involvement: { level: 'hands_off' } };

  const refused = await putPolicy(newOwner, next);
  expect(refused.status()).toBe(409);
  const body = await refused.text();
  expect(body).toContain('involvement_unconfirmed');
  expect(body).toMatch(/level hands-off/);
  expect((await storedPolicy(newOrgId))?.policy_version).toBe(v0);
  expect((await getPolicy(newOwner)).involvement.level).toBe('check_ins');
  expect(await policyEvents(newOrgId)).toHaveLength(events0);

  const ok = await putPolicy(newOwner, next, true);
  expect(ok.status(), await ok.text()).toBe(200);
  const saved = (await ok.json()) as PolicyResponse;
  expect(saved.involvement.level).toBe('hands_off');
  expect(saved.involvement.goWithRecommendations).toBe(false);
  for (const k of KINDS)
    expect(saved.involvement.kinds[k], k).toBe(k === 'release_production' ? 'owner' : 'ada');
  expect((await storedPolicy(newOrgId))?.policy_version).toBe(v0 + 1);

  // the audit trail: one CeoPolicyChanged with the confirmed loosening
  const evs = await policyEvents(newOrgId);
  expect(evs).toHaveLength(events0 + 1);
  expect(evs.at(-1)?.payload.confirmedInvolvement).toEqual(
    expect.arrayContaining(['design_approval', 'hiring', 'sensitive_code', 'level:hands_off']),
  );
});

test("at Hands-off every kind except release to production is Ada's; the always-yours keys stay the owner's", async () => {
  const r = await getPolicy(newOwner);
  expect(r.involvement.level).toBe('hands_off');
  expect(r.effective.classes['devops.approve'].mode).toBe('decide');
  expect(r.effective.classes['card.cancel'].mode).toBe('decide');
  expect(r.effective.classes['agent.retire'].mode).toBe('decide');
  expect(r.effective.classes['card.approve_step'].mode).toBe('decide');
  for (const k of ['finalize_merge', 'completion_action', 'outbound', 'taste_rules'])
    expect(r.effective.delegated, k).toContain(k);
  for (const k of ALWAYS_YOURS) expect(r.effective.delegated, k).not.toContain(k);
});

test('switching one kind back to the owner changes only that kind and needs no confirmation', async () => {
  const before = await getPolicy(newOwner);
  const inv = before.involvement;
  const next = {
    ...before.policy,
    involvement: {
      ...inv,
      kinds: { ...inv.kinds, devops_outside: 'owner' },
      handSet: ['devops_outside'],
    },
  };
  const res = await putPolicy(newOwner, next); // tightening: no confirmation
  expect(res.status(), await res.text()).toBe(200);
  const after = await getPolicy(newOwner);
  expect(after.involvement.level).toBe('hands_off');
  expect(after.involvement.kinds.devops_outside).toBe('owner');
  expect(after.involvement.handSet).toEqual(['devops_outside']);
  for (const k of KINDS.filter((k) => k !== 'devops_outside'))
    expect(after.involvement.kinds[k], k).toBe(inv.kinds[k]);

  // the effective policy differs from the previous one in the DevOps approval class only
  expect(after.effective.classes['devops.approve'].mode).toBe('recommend');
  const strip = (e: any) => ({
    ...e,
    version: 0,
    involvement: undefined,
    classes: { ...e.classes, 'devops.approve': undefined },
  });
  expect(strip(after.effective)).toEqual(strip(before.effective));

  // handing it back to Ada is a loosening again: refused without the confirmation
  const back = {
    ...after.policy,
    involvement: { ...after.involvement, kinds: { ...after.involvement.kinds, devops_outside: 'ada' } },
  };
  const refused = await putPolicy(newOwner, back);
  expect(refused.status()).toBe(409);
  expect(await refused.text()).toContain('involvement_unconfirmed');
  expect((await getPolicy(newOwner)).involvement.kinds.devops_outside).toBe('owner');
});

test('release to production cannot be handed to Ada by a switch (400), and nothing is saved', async () => {
  const before = await getPolicy(newOwner);
  const v0 = (await storedPolicy(newOrgId))?.policy_version;
  const next = {
    ...before.policy,
    involvement: { ...before.involvement, kinds: { ...before.involvement.kinds, release_production: 'ada' } },
  };
  const res = await putPolicy(newOwner, next, true);
  expect(res.status()).toBe(400);
  expect(await res.text()).toContain('release_production');
  expect((await storedPolicy(newOrgId))?.policy_version).toBe(v0);
  expect((await getPolicy(newOwner)).involvement.kinds.release_production).toBe('owner');
});

test('a save without the involvement block (an older client) keeps the stored level and switches', async () => {
  const before = await getPolicy(newOwner);
  const { involvement: _drop, ...rest } = before.policy;
  const res = await putPolicy(newOwner, rest);
  expect(res.status(), await res.text()).toBe(200);
  const after = await getPolicy(newOwner);
  expect(after.involvement).toEqual(before.involvement);
});

test('the Authority tab saves a change at Hands-off without asking about the level, and the level is kept', async () => {
  const before = await getPolicy(newOwner);
  expect(before.policy.delegated).toContain('working_branch');
  await page.goto('/org/ceo?tab=authority');
  await page.getByRole('button', { name: /Take back: Choosing which branch/ }).click();
  await page.getByTestId('ceo-policy-save').click();
  await expect(page.getByTestId('ceo-policy-version')).toContainText(
    `Policy version ${before.policy.version + 1}`,
  );
  await expect(page.getByRole('alert')).toHaveCount(0);
  const after = await getPolicy(newOwner);
  expect(after.policy.delegated).not.toContain('working_branch');
  expect(after.involvement).toEqual(before.involvement);
});

test('a reset restores the default policy and keeps the involvement block', async () => {
  const before = await getPolicy(newOwner);
  const res = await newOwner.post('/api/ceo/policy/reset', { headers: hdr });
  expect(res.status(), await res.text()).toBe(200);
  const after = await getPolicy(newOwner);
  expect(after.policy.delegated).toContain('working_branch');
  expect(after.involvement).toEqual(before.involvement);
  const evs = await policyEvents(newOrgId);
  expect(evs.at(-1)?.payload.note).toBe('reset to defaults');
});

test('moving back to Hands-on is a tightening: saved without a confirmation, the effective policy is the stored one again', async () => {
  const before = await getPolicy(newOwner);
  const res = await putPolicy(newOwner, {
    ...before.policy,
    involvement: { level: 'hands_on', kinds: {}, handSet: [], goWithRecommendations: false },
  });
  expect(res.status(), await res.text()).toBe(200);
  const after = await getPolicy(newOwner);
  expect(after.involvement.level).toBe('hands_on');
  for (const k of KINDS) expect(after.involvement.kinds[k], k).toBe('owner');
  const { involvement: _a, ...eff } = after.effective;
  const { involvement: _b, ...pol } = after.policy;
  expect(eff).toEqual(pol);
});

test('an Admin may read the policy but not change or reset it; the owner of another organization never sees this one', async () => {
  // the owner invites an Admin (a fresh sign-in is the step-up of the run)
  await deleteMailFor(ORG_ADMIN.email);
  const inv = await newOwner.post('/api/org/invitations', {
    data: { email: ORG_ADMIN.email, role: 'admin' },
    headers: hdr,
  });
  expect(inv.status(), await inv.text()).toBe(201);
  const mail = await waitForMail(ORG_ADMIN.email);
  const token = /\/invite\/([A-Za-z0-9_-]+)/.exec(mail.text)?.[1];
  expect(token, mail.text).toBeTruthy();
  const anon = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: hdr });
  const acc = await anon.post(`/api/invitations/${token}/accept`, {
    data: { displayName: ORG_ADMIN.name, password: ORG_ADMIN.password },
  });
  expect(acc.status(), await acc.text()).toBe(201);
  await anon.dispose();
  orgAdmin = await apiAs(ORG_ADMIN.email, ORG_ADMIN.password);

  const r = await getPolicy(orgAdmin);
  expect(r.canEdit).toBe(false);
  expect(r.involvement.level).toBe('hands_on');
  const v0 = (await storedPolicy(newOrgId))?.policy_version;
  const put = await putPolicy(orgAdmin, { ...r.policy, involvement: { level: 'hands_off' } }, true);
  expect(put.status()).toBe(403);
  const reset = await orgAdmin.post('/api/ceo/policy/reset', { headers: hdr });
  expect(reset.status()).toBe(403);
  expect((await storedPolicy(newOrgId))?.policy_version).toBe(v0);
  expect((await getPolicy(newOwner)).involvement.level).toBe('hands_on');

  // the existing organization's owner reads only their own (still no block)
  expect((await getPolicy(oldOwner)).policy.involvement).toBeUndefined();
});

test('the decisions taken for the owner have their table, empty while nothing was decided', async () => {
  const cols = (
    await q<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name='involvement_decisions'`,
    )
  ).map((c) => c.column_name);
  for (const c of ['what', 'why', 'change', 'section', 'basis', 'level', 'subject', 'reversible'])
    expect(cols, c).toContain(c);
  const held = await q(
    `SELECT 1 FROM information_schema.columns WHERE table_name='desk_items' AND column_name='held_for'`,
  );
  expect(held).toHaveLength(1);
  // no CEO workstation in this organization: nothing was held for Ada or decided for the owner
  expect(await q('SELECT 1 FROM involvement_decisions WHERE org_id=$1', [newOrgId])).toHaveLength(0);
  expect(
    await q('SELECT 1 FROM desk_items WHERE org_id=$1 AND held_for IS NOT NULL', [newOrgId]),
  ).toHaveLength(0);
});
