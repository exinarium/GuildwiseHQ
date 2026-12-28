import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RunnerPairRequestSchema } from '../src/api/workstations.ts';
import { DomainEventSchema } from '../src/events/index.ts';
import { isOfficeStage, OFFICE_TEXT, OfficeReasonSchema, officeRefusal } from '../src/setup/office.ts';

const screens = readFileSync(
  fileURLToPath(new URL('../../../docs/design/v2/GW2-02-SCREENS.md', import.meta.url)),
  'utf8',
);

describe('office work only', () => {
  it('uses the screen words exactly as the design set writes them', () => {
    const drawn = [
      OFFICE_TEXT.noAdmin.title,
      OFFICE_TEXT.noAdmin.body,
      OFFICE_TEXT.noAdmin.askIt,
      OFFICE_TEXT.noAdmin.askItDetail,
      OFFICE_TEXT.noAdmin.otherComputer,
      OFFICE_TEXT.noAdmin.retry,
      OFFICE_TEXT.office.title,
      OFFICE_TEXT.office.detail,
      OFFICE_TEXT.virtualization.title,
      OFFICE_TEXT.virtualization.server,
      OFFICE_TEXT.virtualization.retry,
      OFFICE_TEXT.virtualization.showMeHowOn('Dell XPS 15'),
      OFFICE_TEXT.key.title,
      OFFICE_TEXT.key.detail,
      OFFICE_TEXT.key.action,
    ];
    for (const line of drawn) expect(screens).toContain(line);
    expect(screens).toContain(`${OFFICE_TEXT.virtualization.body} We found your model`);
  });

  it('says "your team" where the boards draw the agents as a group (plain words)', () => {
    expect(OFFICE_TEXT.noAdmin.otherComputerDetail).toBe(
      'Your team works there. You still run everything from this PC.',
    );
    expect(OFFICE_TEXT.virtualization.serverDetail).toBe(
      'Skip this PC. Your team works on a server you rent.',
    );
  });

  it('explains a refusal with the reason, the fix and the help link', () => {
    const r = officeRefusal('code_project', 'virtualization_off');
    expect(r.code).toBe('office_only_workstation');
    expect(r.body).toContain('Virtualization is switched off');
    expect(r.fix).toContain('BIOS/UEFI');
    expect(r.helpHref).toBe('/help/install-troubleshooting#windows-virtualization');
    expect(officeRefusal('code_role', 'no_admin').fix).toContain('administrator');
    expect(officeRefusal('repository').helpHref).toBe('/help/install-troubleshooting#office-work-only');
  });

  it('treats only a stage with no worktree, environment or capabilities as office work', () => {
    expect(isOfficeStage({ worktree: 'none', environment: 'none', requiredCapabilities: [] })).toBe(true);
    expect(isOfficeStage({ worktree: 'card', environment: 'none', requiredCapabilities: [] })).toBe(false);
    expect(isOfficeStage({ worktree: 'none', environment: 'project', requiredCapabilities: [] })).toBe(false);
    expect(isOfficeStage({ worktree: 'none', requiredCapabilities: ['node'] })).toBe(false);
  });

  it('carries the mode and reason on pairing, absent meaning full', () => {
    const base = { code: 'c', name: 'PC', platform: 'win32-x64', hostname: 'h', runnerVersion: '1' };
    expect(RunnerPairRequestSchema.parse(base).mode).toBeUndefined();
    const office = RunnerPairRequestSchema.parse({ ...base, mode: 'office', officeReason: 'no_admin' });
    expect(office.mode).toBe('office');
    expect(() => RunnerPairRequestSchema.parse({ ...base, officeReason: 'nope' })).toThrow();
    expect(OfficeReasonSchema.options).toEqual(['no_admin', 'virtualization_off', 'linux_feature_failed']);
  });

  it('defines the mode change event', () => {
    const ev = DomainEventSchema.safeParse({
      type: 'WorkstationModeChanged',
      payload: { workstationId: '00000000-0000-4000-8000-000000000001', mode: 'office' },
    });
    expect(ev.error?.issues.some((i) => i.path.join('.').startsWith('payload')) ?? false).toBe(false);
  });
});
