import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEVOPS_REQUEST_NOTICE,
  DEVOPS_SCAN_COMMANDS,
  DEVOPS_SCAN_DROP,
  DEVOPS_SCAN_REQUEST_NOTICE,
  type DevopsShift,
  dropSections,
  getBuiltinRole,
  ORG_TEXT_NOTICE,
  ORG_TEXT_NOTICE_SCAN,
  renderDevopsPrompt,
  roleSectionsToDrop,
  SCAN_CLI_FLAGS,
  SCAN_COMMAND_FLAGS,
  scanCliFlagNames,
} from '../src/index.ts';

// The DevOps role text before its passages moved under `##` headings: the baseline every sentence is checked against.
const V10 = readFileSync(new URL('./fixtures/devops-role-v10.md', import.meta.url), 'utf8');
const role = getBuiltinRole('devops');
const text = role?.instructions ?? '';

/** The sentences of a role text, without list markers. */
const sentences = (md: string): string[] =>
  md
    .split('\n')
    .map((l) => l.replace(/^\d+[a-z]?\.\s+/, '').trim())
    .filter((l) => l && !l.startsWith('#'))
    .flatMap((l) => l.split(/(?<=[.;:])\s+(?=[A-Z`])/))
    .map((s) => s.trim())
    .filter(Boolean);

// Removed on purpose in v12: repository hygiene runs as the runner's own routine, no session runs a command for it.
const RETIRED_IN_V12 = [
  "Once a day (and when the manager asks) you get a repository hygiene request that lists this workstation's project repositories: local path, remote and working branch.",
  'Run `aom hygiene run`; it ends the request.',
  'It fetches and pulls, commits uncommitted changes to the working branch and pushes, pushes unpushed commits and deletes merged branches of finished cards, and it logs everything.',
];

describe('the DevOps role text keeps every instruction', () => {
  it('is version 13', () => {
    expect(role?.version).toBe(13);
  });
  it('the purpose says computer, not workstation (v13)', () => {
    expect(role?.purpose).toBe(
      'Does any task in the real environment of its computer: deploys, files, installs, system updates, services, git sync. One per user per computer.',
    );
    expect(role?.purpose).not.toContain('workstation');
  });
  it('every sentence of the previous text is still there (only list markers changed)', () => {
    const now = text.replace(/^\d+[a-z]?\.\s+/gm, '');
    const missing = sentences(V10).filter((s) => !now.includes(s) && !RETIRED_IN_V12.includes(s));
    expect(missing).toEqual([]);
    expect(sentences(V10).length).toBeGreaterThan(30);
  });
  it('the sentences retired in v12 were in the previous text and are gone now', () => {
    for (const s of RETIRED_IN_V12) {
      expect(sentences(V10)).toContain(s);
      expect(text).not.toContain(s);
    }
    expect(text).toContain("The runner tidies this workstation's project repositories on its own");
  });
  it('the passages on approvals, new repositories and hygiene are still in the text of a request that is not a scan', () => {
    const md = dropSections(text, roleSectionsToDrop('devops', 'devops'));
    expect(md).toBe(text);
    for (const c of [
      'aom devops-approval',
      'aom repo create',
      '## Repository hygiene',
      'aom git connect',
      'aom card comment',
    ])
      expect(md).toContain(c);
  });
  it('a read-only scan drops exactly the passages on commands it cannot use', () => {
    const md = dropSections(text, roleSectionsToDrop('devops', 'devops', { readOnlyScan: true }));
    for (const t of DEVOPS_SCAN_DROP) {
      expect(text).toContain(`## ${t}\n`);
      expect(md).not.toContain(`## ${t}`);
    }
    for (const c of [
      'aom devops-approval',
      'aom repo create',
      'aom hygiene run',
      'aom git',
      'aom card',
      'aom run',
    ])
      expect(md).not.toContain(c);
    expect(md).toContain('You are the DevOps engineer for one workstation');
    expect(md).toContain('1. Read the request');
    expect(md).toContain('3. When done, log every command');
    expect(md).toContain('## Asking a question');
    expect(md).toContain('aom devops-question --text');
  });
});

describe('roleSectionsToDrop for a read-only scan', () => {
  it('drops the DevOps scan sections for any DevOps role key, only in a DevOps shift', () => {
    expect(roleSectionsToDrop('devops', 'devops', { readOnlyScan: true })).toEqual([...DEVOPS_SCAN_DROP]);
    expect(roleSectionsToDrop('my-devops', 'devops', { readOnlyScan: true })).toEqual([...DEVOPS_SCAN_DROP]);
    expect(roleSectionsToDrop('devops', 'devops', { readOnlyScan: false })).toEqual([]);
    expect(roleSectionsToDrop('ba', 'card', { readOnlyScan: true })).toEqual(
      roleSectionsToDrop('ba', 'card'),
    );
  });
});

describe('SCAN_CLI_FLAGS', () => {
  it('declares the flags of every scan command', () => {
    for (const c of DEVOPS_SCAN_COMMANDS)
      expect(SCAN_COMMAND_FLAGS[c.command]).toBe(SCAN_CLI_FLAGS[c.command]);
  });
  it('devops-question reads --text and --reason', () => {
    expect(scanCliFlagNames('devops-question')).toEqual({ switches: [], values: ['text', 'reason'] });
  });
  it('devops-done: the summary file flag is the one textFlag derives from the summary flag', () => {
    const D = SCAN_CLI_FLAGS['devops-done'].values;
    expect(D.summaryFile).toBe(`${D.summary}-file`);
  });
  it('the offered devops-question usage is built from the declaration', () => {
    const q = DEVOPS_SCAN_COMMANDS.find((c) => c.command === 'devops-question');
    expect(q && 'usage' in q ? q.usage : '').toMatch(/^aom devops-question --text ".*" --reason ".*"$/);
    expect(q && 'outcome' in q).toBe(false);
  });
});

describe('the request notices of a scan name no command the scan cannot run', () => {
  const plain: DevopsShift = {
    requestId: '0190a1b2-0000-7000-8000-000000000001',
    threadId: '0190a1b2-0000-7000-8000-000000000001',
    summary: 'Scan with DevOps',
    requestedBy: { kind: 'agent', id: '0190a1b2-0000-7000-8000-000000000002', name: 'Ada' },
    workstationName: 'Desk',
    access: { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false },
    history: [],
  };
  it('the scan notices differ from the others only in that clause', () => {
    expect(ORG_TEXT_NOTICE_SCAN).not.toBe(ORG_TEXT_NOTICE);
    expect(ORG_TEXT_NOTICE_SCAN).not.toMatch(/`aom [a-z]/);
    expect(DEVOPS_SCAN_REQUEST_NOTICE).not.toBe(DEVOPS_REQUEST_NOTICE);
    expect(DEVOPS_SCAN_REQUEST_NOTICE).not.toContain('aom devops-approval');
  });
  it('a scan gets the scan notices; any other request keeps the full ones', () => {
    const other = renderDevopsPrompt(plain);
    expect(other).toContain(ORG_TEXT_NOTICE);
    expect(other).toContain(DEVOPS_REQUEST_NOTICE);
    const scan = renderDevopsPrompt({ ...plain, scanKind: 'run_scan' });
    expect(scan).toContain(ORG_TEXT_NOTICE_SCAN);
    expect(scan).toContain(DEVOPS_SCAN_REQUEST_NOTICE);
    expect(scan).not.toContain('aom devops-approval');
    expect(scan).not.toContain('aom sudo');
  });
});
