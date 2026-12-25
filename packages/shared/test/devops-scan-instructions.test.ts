import { describe, expect, it } from 'vitest';
import {
  commandForOutcome,
  DEVOPS_SCAN_COMMANDS,
  DEVOPS_SCAN_OUTCOMES,
  DEVOPS_SCAN_RPC,
  type DevopsShift,
  devopsBriefOutcomes,
  devopsScanOffered,
  getBuiltinRole,
  isDevopsScan,
  renderDevopsInstructions,
} from '../src/index.ts';
import { buildBrief, U } from './fixtures.ts';

// A read-only scan's instructions name only the `aom` commands and outcomes the scan may use. Everything allowed or
// refused here is derived from the shared scan list the runner's guard reads; no list is copied.

const base: DevopsShift = {
  requestId: U.c,
  threadId: U.c,
  summary: 'Scan with DevOps',
  requestedBy: { kind: 'agent', id: U.d, name: 'Ada' },
  workstationName: 'Desk',
  access: { allowInstall: true, allowDocker: false, allowedPaths: ['/srv/apps'], sudo: false },
  history: [],
};

const scanBody = (area: 'run' | 'deploy'): DevopsShift['scan'] => ({
  area,
  projectKey: 'WEB',
  projectName: 'Website',
  repos: [{ repoId: U.a, name: 'web', remoteUrlNormalized: 'github.com/acme/web' }],
  runInstructions: '',
  repoInstructions: [],
  currentPlan: null,
});

/** Card, worktree, repair and platform guard: the sections a scan must leave out are all asked for. */
const extras: Partial<DevopsShift> = {
  card: {
    ref: 'WEB-12',
    title: 'Add login page',
    branch: 'feature/web-12',
    worktreePath: '/home/u/worktrees/WEB-12',
  },
  repair: { action: 'remove-stale-lock', params: { lock: 'index' } },
  platformGuard: true,
  origin: 'ceo',
};

const scans: Array<[string, DevopsShift]> = [
  ['run_scan', { ...base, scanKind: 'run_scan', scan: scanBody('run') }],
  ['deploy_scan', { ...base, scanKind: 'deploy_scan', scan: scanBody('deploy') }],
  ['scanKind only', { ...base, scanKind: 'run_scan' }],
  ['scan only', { ...base, scan: scanBody('run') }],
  [
    'scan with card, repair and platform guard',
    { ...base, ...extras, scanKind: 'run_scan', scan: scanBody('run') },
  ],
];

const brief = {
  ...buildBrief(),
  agent: { id: U.b, name: 'Atlas', seniority: 'senior' as const },
  shift: { ...buildBrief().shift, kind: 'devops' as const, outcomes: devopsBriefOutcomes() },
};

const builtinRole = getBuiltinRole('devops');
const withBuiltinRole = () => {
  if (!builtinRole) throw new Error('no built-in DevOps role');
  return {
    ...brief,
    role: { ...brief.role, instructions: builtinRole.instructions, coreRules: builtinRole.coreRules ?? [] },
  };
};

const sharedNames = DEVOPS_SCAN_COMMANDS.map((c) => c.command as string);
const offeredNames = devopsScanOffered().map((c) => c.command as string);
const refusedOutcomes = devopsBriefOutcomes().filter((o) => !DEVOPS_SCAN_OUTCOMES.includes(o.id));
const verbOf = (o: (typeof refusedOutcomes)[number]) => `aom ${commandForOutcome(o).split(' ')[1]}`;

/** The `aom` command names (one or two words) a text names in backticks or plain words. */
function aomNames(text: string): string[] {
  return [...text.matchAll(/\baom ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)].map((m) =>
    m[2] && !m[2].startsWith('-') ? `${m[1]} ${m[2]}` : (m[1] as string),
  );
}

/** Every `aom` command the instructions of a non-scan request name, without those a scan may run. */
const refusedVerbs = (() => {
  const md = renderDevopsInstructions(brief, { ...base, ...extras });
  const names = new Set(aomNames(md));
  return [...names].filter((n) => !sharedNames.some((s) => n === s || n.startsWith(`${s} `)));
})();

/** Every `aom ` in the text starts with an offered command followed by a character that ends the name. */
function onlyOffered(text: string): string[] {
  const bad: string[] = [];
  for (const m of text.matchAll(/\baom /g)) {
    const rest = text.slice((m.index ?? 0) + 4);
    if (!offeredNames.some((n) => rest.startsWith(n) && !/^[a-z-]/.test(rest.slice(n.length))))
      bad.push(rest.slice(0, 40));
  }
  return bad;
}

/** The text without its `# Role instructions` section (the organisation's role text is not the renderer's). */
const withoutRole = (md: string) =>
  md.replace(/# Role instructions\n[\s\S]*?\n# Core rules\n/, '# Core rules\n');

describe('DevOps scan list', () => {
  it('offers setup propose, deploy probe, deploy status, devops-done and devops-question; a scan reports devops_done only', () => {
    expect(offeredNames).toEqual([
      'setup propose',
      'deploy probe',
      'deploy status',
      'devops-done',
      'devops-question',
    ]);
    expect(DEVOPS_SCAN_OUTCOMES).toEqual(['devops_done']);
    expect([...DEVOPS_SCAN_RPC].sort()).toEqual([
      'deploy.probe',
      'deploy.status',
      'devops.audit',
      'setup.propose',
    ]);
  });
  it('isDevopsScan: a scan body or a scan kind', () => {
    expect(isDevopsScan({ scanKind: 'run_scan' })).toBe(true);
    expect(isDevopsScan({ scan: scanBody('deploy') })).toBe(true);
    expect(isDevopsScan({})).toBe(false);
  });
  it('the non-scan instructions name refused verbs to check against', () => {
    expect(refusedVerbs.length).toBeGreaterThan(5);
    expect(refusedVerbs).toEqual(expect.arrayContaining(['toolchain add', 'repo create', 'git status']));
  });
});

describe('DevOps instructions of a read-only scan', () => {
  for (const [name, devops] of scans) {
    it(`${name}: names every offered command and allowed outcome`, () => {
      const md = renderDevopsInstructions(brief, devops);
      expect(md).toContain('# What a scan may run');
      for (const c of devopsScanOffered()) expect(md).toContain(c.usage);
      for (const o of devopsBriefOutcomes().filter((x) => DEVOPS_SCAN_OUTCOMES.includes(x.id)))
        expect(md).toContain(commandForOutcome(o));
    });
    it(`${name}: names no refused verb and no refused outcome`, () => {
      const md = renderDevopsInstructions(brief, devops);
      expect(onlyOffered(md)).toEqual([]);
      for (const v of refusedVerbs) expect(md).not.toContain(`aom ${v}`);
      for (const o of refusedOutcomes) {
        expect(md).not.toContain(o.id);
        expect(md).not.toContain(commandForOutcome(o));
        expect(md).not.toContain(verbOf(o));
      }
    });
    it(`${name}: with the built-in DevOps role, the text outside the role names nothing refused`, () => {
      const md = renderDevopsInstructions(withBuiltinRole(), devops);
      expect(md).toContain('its other commands (approvals, installs, tool registration, repositories, git)');
      const own = withoutRole(md);
      expect(own).not.toContain('# Role instructions');
      expect(onlyOffered(own)).toEqual([]);
      for (const o of refusedOutcomes) expect(own).not.toContain(o.id);
    });
  }
  it('leaves out granted access, repair, recheck and card sections, and keeps the platform guard', () => {
    const md = renderDevopsInstructions(brief, { ...base, ...extras, scanKind: 'run_scan' });
    for (const gone of [
      '# Granted access',
      '# Repair actions',
      '# Before you ask for more access',
      '# The card of this request',
      'Log every command that changed the environment',
    ])
      expect(md).not.toContain(gone);
    expect(md).toContain('# Platform guard');
    expect(md).toContain('# Closing the request');
    expect(md).toContain('Ada (the CEO) asked for this.');
    expect(md).toContain('# Boundaries');
    expect(md).toContain(
      'Read-only: write only the proposal and the summary files in your scratch directory',
    );
    expect(md).toContain(`at most ${brief.shift.maxShiftMinutes} minutes`);
  });
});
