import { describe, expect, it } from 'vitest';
import { MOVE_BLOCK_LABEL } from '../src/api/agents.ts';
import { PUSH_CATEGORY_INFO } from '../src/api/push.ts';
import { APP_ERROR_TEXT } from '../src/apps/index.ts';
import { withCeoName } from '../src/ceo/decided-for-you.ts';
import { CEO_LIMIT_FIELDS, CLASS_LABEL } from '../src/ceo/policy.ts';
import { OWNER_WORD_CATEGORY_LABEL } from '../src/desk/owner-word.ts';
import { grantPlace, SWITCH_PLACES, WRITE_PLACES_NOTE } from '../src/devops/switch-places.ts';
import { GATE_INFO } from '../src/governance/index.ts';
import { baseUrlEndpointProblem } from '../src/models/private-endpoints.ts';
import { DIAGNOSTICS_CONSENT_TEXT } from '../src/orgs/diagnostics-consent.ts';
import { PLANS } from '../src/orgs/plans.ts';
import { oldWordsPattern } from '../src/plain-words/index.ts';
import { SCHEDULE_EVENT_TRIGGERS } from '../src/schedules/index.ts';
import { officeRefusal } from '../src/setup/office.ts';

/** Every string inside a value (objects, arrays), for the old-word checks. */
function texts(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) texts(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) texts(x, out);
  return out;
}

const OLD = new RegExp(`${oldWordsPattern().source}|\\bthe CEO\\b|\\byour CEO\\b`, 'i');

describe('people texts the web shows use plain words', () => {
  it('the move-all labels name the computer, the private space and the CEO by name', () => {
    expect(MOVE_BLOCK_LABEL.one_devops).toBe('One DevOps engineer per computer');
    expect(MOVE_BLOCK_LABEL.workstation_limit).toBe('The computer is full');
    expect(MOVE_BLOCK_LABEL.sandbox_gate).toBe('No private space');
    expect(withCeoName(MOVE_BLOCK_LABEL.ceo, 'Max')).toBe("Max moves on Max's page");
    expect(texts(MOVE_BLOCK_LABEL).filter((t) => OLD.test(t))).toEqual([]);
  });

  it('the notification settings say computer', () => {
    expect(PUSH_CATEGORY_INFO.runner_alerts.label).toBe('Computer offline, login expired, usage limit');
    expect(PUSH_CATEGORY_INFO.workstation_approvals.label).toBe('Approvals on your computers');
    expect(texts(PUSH_CATEGORY_INFO).filter((t) => OLD.test(t))).toEqual([]);
  });

  it('the CEO policy labels say computer and name the CEO', () => {
    expect(CLASS_LABEL['agent.move_workstation']).toBe('Move an agent to another computer');
    expect(withCeoName(CEO_LIMIT_FIELDS.maxCeoHiredActive.label, 'Max')).toBe(
      'Active agents Max may have hired',
    );
    expect(texts(CEO_LIMIT_FIELDS).filter((t) => OLD.test(t))).toEqual([]);
  });

  it('the DevOps switch places name the Computers page and the private space', () => {
    expect(SWITCH_PLACES.paths).toBe(
      'Computers page > the computer > DevOps access > "Writable paths outside the private space of the agents"',
    );
    expect(grantPlace(null, 'org-1')).toMatch(/^a one-time step in a terminal on the computer: `/);
    expect(WRITE_PLACES_NOTE).toMatch(/\(on the computer\)\.$/);
  });

  it('the app, plan, gate, consent, office and automation texts have no old word', () => {
    const all = [
      ...texts(APP_ERROR_TEXT),
      ...texts(OWNER_WORD_CATEGORY_LABEL),
      ...texts(GATE_INFO),
      ...DIAGNOSTICS_CONSENT_TEXT,
      ...texts(PLANS),
      ...texts(SCHEDULE_EVENT_TRIGGERS),
      ...texts(officeRefusal('code_role', 'no_admin')),
      ...texts(officeRefusal('code_role', null)),
    ];
    expect(all.filter((t) => OLD.test(t))).toEqual([]);
    expect(APP_ERROR_TEXT.runner_too_old).toBe(
      'The Guildwise app on this computer is too old for automated apps: update it.',
    );
  });

  it('CEO texts are written with Ada so the configured name replaces it', () => {
    const notify = SCHEDULE_EVENT_TRIGGERS.find((t) => t.id === 'ceo_notification');
    expect(withCeoName(notify?.label ?? '', 'Max')).toBe('Max notifies you');
    expect(withCeoName(GATE_INFO.deploy.note ?? '', 'Max')).toBe(
      'Max’s deploys follow Max’s policy; release gates of a project apply on top.',
    );
    expect(withCeoName(DIAGNOSTICS_CONSENT_TEXT[0] ?? '', 'Max')).toMatch(/^When this is on, Max may share /);
  });

  it('a private endpoint refusal says computer', () => {
    expect(baseUrlEndpointProblem('http://10.0.0.5:8080/v1', [])).toBe(
      "10.0.0.5:8080 is on a private network. Add it to this computer's private endpoints first.",
    );
  });
});
