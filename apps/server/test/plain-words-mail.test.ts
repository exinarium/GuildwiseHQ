import { oldWordsPattern } from '@aom/shared/plain-words';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cloudProblemMail } from '../src/cloud/mail.ts';
import { briefingMail } from '../src/mail/briefing.ts';
import { ceoNotifyMail, ceoReportMail } from '../src/mail/ceo.ts';
import type { MailMessage } from '../src/mail/mailer.ts';
import { newWorkstationMail } from '../src/mail/security-notices.ts';
import { ceoName, DEFAULT_CEO_NAME } from '../src/push/ceo-name.ts';
import { runnerReinstallMail } from '../src/runner-gateway/signed-sweep.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

// The mails and notifications the server sends use the plain words: computer, the Guildwise app, Team, and the CEO's own
// name. The tagline "guild of AI agents" and a plural "agents" in a sentence stay.

const OLD_WORDS = new RegExp(`${oldWordsPattern().source}|\\byour ceo\\b`, 'i');
const origin = 'https://app.example.com';
const all = (m: MailMessage) => `${m.subject}\n${String(m.text)}\n${String(m.html)}`;

describe('mails use the plain words', () => {
  it('the new-computer security notice', () => {
    const m = newWorkstationMail({
      to: 'o@example.com',
      name: 'Olu',
      workstation: { name: 'laptop', platform: 'linux', hostname: 'olu-pc' },
      when: new Date('2026-12-28T10:00:00Z'),
      ip: '203.0.113.5',
      origin,
    });
    expect(m.subject).toBe('A new computer was added to your account');
    expect(String(m.text)).toContain('New computer added');
    expect(String(m.text)).toContain('A computer was just linked to your account as "laptop"');
    expect(String(m.text)).toContain('Host name');
    expect(all(m)).not.toMatch(OLD_WORDS);
  });

  it('the cloud computer problem mail', () => {
    const m = cloudProblemMail({
      to: 'o@example.com',
      name: 'cloud-1',
      title: 'Credits ran out',
      text: 'Top up.',
      origin,
    });
    expect(String(m.text)).toContain('Cards that need this computer wait until it runs again.');
    expect(String(m.text)).toContain('You receive this because you set up this cloud computer.');
    expect(all(m)).not.toMatch(OLD_WORDS);
  });

  it('the reinstall mail after the signed-release sweep', () => {
    const one = runnerReinstallMail({
      to: 'o@example.com',
      displayName: 'Olu',
      workstations: ['laptop'],
      origin,
    });
    expect(one.subject).toBe('Reinstall the Guildwise app on laptop');
    const two = runnerReinstallMail({
      to: 'o@example.com',
      displayName: 'Olu',
      workstations: ['a', 'b'],
      origin,
    });
    expect(two.subject).toBe('Reinstall the Guildwise app on 2 computers');
    expect(String(two.text)).toContain('Your computer needs a fresh install of the Guildwise app');
    expect(String(two.text)).toContain('so it unpaired the computers below');
    expect(all(two)).not.toMatch(OLD_WORDS);
  });

  it('the briefing heads its health list "Team and computers"', () => {
    const m = briefingMail({
      to: 'o@example.com',
      name: 'Olu',
      origin,
      unsubscribeUrl: `${origin}/u`,
      data: {
        orgName: 'Acme',
        manager: false,
        week: '2026-W52',
        mondayLabel: '2026-12-28',
        done: { count: 0, items: [] },
        waiting: { count: 0, qa: 0, approvals: 0, items: [] },
        blocked: { count: 0, items: [] },
        health: [{ title: 'laptop is offline', detail: 'since 09:00' }],
      },
    });
    expect(String(m.html)).toContain('Team and computers');
    expect(String(m.text)).toContain('TEAM AND COMPUTERS');
    expect(all(m)).not.toMatch(/agents and workstations/i);
  });
});

describe('mails of the CEO use its configured name', () => {
  it('names the CEO in the subject, heading and note', () => {
    const m = ceoNotifyMail({
      to: 'o@example.com',
      origin,
      ceoName: 'Mira',
      kind: 'needs_you',
      title: 'Approve the plan',
      text: 'The plan is ready.',
    });
    expect(m.subject).toBe('Mira: Approve the plan');
    expect(String(m.text)).toContain('Mira needs you');
    expect(String(m.text)).toContain(`From Mira. Choose which of these mails you get: ${origin}/org/ceo`);
    expect(all(m)).not.toMatch(OLD_WORDS);
  });

  it.each([
    ['urgent', 'Urgent: Mira needs to tell you something'],
    ['task_done', 'A task you gave Mira is done'],
  ] as const)('the %s heading', (kind, heading) => {
    const m = ceoNotifyMail({ to: 'o@example.com', origin, ceoName: 'Mira', kind, title: 't', text: 'x' });
    expect(String(m.text)).toContain(heading);
  });

  it('a fallback daily report says the CEO by name was not available', () => {
    const m = ceoReportMail({
      to: 'o@example.com',
      name: 'Olu',
      origin,
      ceoName: 'Mira',
      localDate: '2026-12-28',
      report: 'Facts.',
      fallback: true,
    });
    expect(String(m.text)).toContain('Generated by the server: Mira was not available.');
    expect(all(m)).not.toMatch(OLD_WORDS);
  });

  it('a push without a known name says Ada (the push texts are covered in push-watch-text.test.ts)', () => {
    expect(DEFAULT_CEO_NAME).toBe('Ada');
  });
});

describe('ceoName()', () => {
  let w: World;
  let orgId: string;
  beforeAll(async () => {
    w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
    orgId = (
      await q(`SELECT id FROM organizations WHERE owner_user_id=$1 ORDER BY created_at LIMIT 1`, [w.owner.id])
    )[0]!.id as string;
  });
  afterAll(async () => {
    await w.t.close();
    await closeAdminPool();
  });

  it('is Ada for an organization without a CEO', async () => {
    expect(await ceoName(w.t.app.ctx.pool, '00000000-0000-4000-8000-000000000000')).toBe('Ada');
  });

  it('is the name the customer gave the CEO', async () => {
    await appoint(w, 'Mira');
    expect(await ceoName(w.t.app.ctx.pool, orgId)).toBe('Mira');
    await q(`UPDATE agents SET name='Juno' WHERE org_id=$1 AND role_key='ceo'`, [orgId]);
    expect(await ceoName(w.t.app.ctx.pool, orgId)).toBe('Juno');
  });
});
