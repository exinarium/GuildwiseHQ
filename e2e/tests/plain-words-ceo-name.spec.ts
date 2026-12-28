import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { apiAs, inviteAndAccept } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { ADMIN, DATABASE_URL, ROOT, runEmail } from '../support/env.ts';
import { waitForMailMatching } from '../support/mail.ts';

/**
 * The notice and the e-mail the server sends when the CEO cannot work while something urgent waits for it name the CEO
 * by the name the customer gave it (Ada when none was given) and speak plain words: computer, the Guildwise app,
 * private space. The CEO of a new organization has no computer yet, so after 30 minutes with an urgent wake the owner
 * gets one desk notice and one e-mail.
 */
test.describe.configure({ mode: 'serial' });

const OLD_WORDS = /\b(runners?|workstations?|sandbox(es|ed)?|distros?|dedicated user|installer|CEO agent)\b/i;

type Org = { label: string; ceoName: string; email: string; api?: APIRequestContext; orgId?: string };
const ORGS: Org[] = [
  { label: 'renamed', ceoName: 'Morgan', email: runEmail('ceoname-morgan') },
  { label: 'default', ceoName: 'Ada', email: runEmail('ceoname-ada') },
];

test.beforeAll(async () => {
  const admin = await apiAs(ADMIN.email, ADMIN.password);
  for (const o of ORGS)
    await inviteAndAccept(admin, {
      email: o.email,
      name: `E2E ${o.ceoName} Owner`,
      password: 'ceo-name-password-12345',
    });
  await admin.dispose();
  // the built-in CEO of each new organization; it has no computer, so it cannot work
  execFileSync('pnpm', ['--filter', '@aom/server', 'exec', 'tsx', `${ROOT}/e2e/support/provision-ceo.ts`], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL, AOM_NO_LEAN_TEAM: 'true' },
    stdio: 'pipe',
  });
  for (const o of ORGS) {
    o.api = await apiAs(o.email, 'ceo-name-password-12345');
    o.orgId = (await (await o.api.get('/api/org')).json()).id as string;
  }
});
test.afterAll(async () => {
  for (const o of ORGS) await o.api?.dispose();
  await pool.end();
});

const advance = async (api: APIRequestContext, ms: number): Promise<Date> => {
  const r = await api.post('/api/test/clock', { data: { advanceMs: ms } });
  expect(r.ok(), await r.text()).toBeTruthy();
  return new Date((await r.json()).now as string);
};

test('setup: the CEO of one organization is named Morgan, the other keeps the default name', async () => {
  // the name is the CEO agent's own name, given when it is hired (there is no rename call): set it as the customer did
  await q(`UPDATE agents SET name='Morgan' WHERE id=(SELECT agent_id FROM ceo_settings WHERE org_id=$1)`, [
    ORGS[0]!.orgId,
  ]);
  for (const o of ORGS) {
    const name = (
      await q<{ name: string }>(
        'SELECT a.name FROM agents a JOIN ceo_settings c ON c.agent_id = a.id WHERE c.org_id=$1',
        [o.orgId],
      )
    )[0]?.name;
    expect(name, o.label).toBe(o.ceoName);
  }
});

test('an urgent wake the CEO cannot take: the desk notice and the e-mail use the CEO name and plain words', async () => {
  const now = await advance(ORGS[0]!.api!, 0);
  for (const o of ORGS)
    await q(
      `INSERT INTO ceo_wakes (org_id, reason, urgency, subject_kind, subject_label, created_at)
       VALUES ($1,'card_blocked','urgent','card','Something urgent',$2)`,
      [o.orgId, now],
    );
  await advance(ORGS[0]!.api!, 31 * 60_000);
  for (const o of ORGS) {
    let notice: { title: string; body: string } | undefined;
    for (let i = 0; i < 4 && !notice; i++) {
      notice = (
        await q<{ title: string; body: string }>(
          `SELECT title, body FROM desk_items WHERE org_id=$1 AND subkind='ceo_notice' AND subject_key='ceo_notice:urgent:offline'`,
          [o.orgId],
        )
      )[0];
      if (!notice) await advance(o.api!, 6 * 60_000);
    }
    expect(notice, `${o.label}: the offline notice was raised`).toBeTruthy();
    // the desk notice the person reads
    expect(notice!.title, o.label).toBe(`${o.ceoName} is offline`);
    expect(notice!.body, o.label).toContain(`Something urgent is waiting for ${o.ceoName}`);
    expect(notice!.body, o.label).toContain('Bring the computer back online');
    expect(`${notice!.title}\n${notice!.body}`, `${o.label}: desk notice`).not.toMatch(OLD_WORDS);
    if (o.ceoName !== 'Ada') expect(notice!.body, o.label).not.toContain('Ada');

    // the e-mail to the owner
    const mail = await waitForMailMatching(o.email, new RegExp(`^${o.ceoName}: ${o.ceoName} is offline$`));
    expect(mail.text, o.label).toContain(`Urgent: ${o.ceoName} needs to tell you something`);
    expect(mail.text, o.label).toContain(`From ${o.ceoName}.`);
    expect(mail.text, o.label).toContain(`Something urgent is waiting for ${o.ceoName}`);
    expect(`${mail.subject}\n${mail.text}`, `${o.label}: e-mail`).not.toMatch(OLD_WORDS);
    if (o.ceoName !== 'Ada') expect(mail.text, o.label).not.toMatch(/\bAda\b/);
  }
});

test('a Desk decision the CEO proposes or recommends names the CEO as configured', async () => {
  type Decision = {
    choices: { id: string; label: string }[];
    recommended: { choiceId: string; reason: string } | null;
  };
  for (const o of ORGS) {
    const proposal = randomUUID();
    const recommended = randomUUID();
    // a proposal of the CEO without a written reason, and an approval the CEO recommends without a reason
    await q(
      `INSERT INTO desk_items (id, org_id, kind, subkind, title, blocking, data, created_at, updated_at)
       VALUES ($1,$2,'approval','ceo_recommendation','Plain words proposal',true,'{}',now(),now())`,
      [proposal, o.orgId],
    );
    await q(
      `INSERT INTO desk_items (id, org_id, kind, subkind, title, blocking, data, ceo_recommendation, created_at, updated_at)
       VALUES ($1,$2,'approval','ceo_recommendation','Plain words recommended',true,'{}',$3,now(),now())`,
      [recommended, o.orgId, JSON.stringify({ option: 'rejected', text: null })],
    );
    const items = (await (await o.api!.get('/api/desk')).json()).items as Array<{
      id: string;
      decision?: Decision;
    }>;
    const p = items.find((i) => i.id === proposal)?.decision;
    const r = items.find((i) => i.id === recommended)?.decision;
    expect(p?.recommended, `${o.label}: proposal`).toEqual(
      expect.objectContaining({
        choiceId: 'approved',
        reason: `${o.ceoName} proposes this; the reason is above.`,
      }),
    );
    expect(r?.recommended, `${o.label}: recommendation`).toEqual(
      expect.objectContaining({ choiceId: 'rejected', reason: `${o.ceoName} recommends this.` }),
    );
    if (o.ceoName !== 'Ada') expect(JSON.stringify([p, r]), o.label).not.toMatch(/\bAda\b/);
    await q(`UPDATE desk_items SET status='dismissed' WHERE id = ANY($1::uuid[])`, [[proposal, recommended]]);
  }
});
