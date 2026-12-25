import { DEVOPS_SCAN_DROP, getBuiltinRole, type ServerToRunnerOf, type ShiftBrief } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';
import { isReadOnlyScan, scanBoxNote, shiftTexts } from '../src/devops/requests.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

// The full prompt of a read-only scan (instructions with the built-in DevOps role text, the prompt and the scan's box
// note) names no `aom` command the scan guard refuses. "Refused" is the guard's own verdict; no list is copied.

type ShiftStartMsg = ServerToRunnerOf<'shift.start'>;

const ROOT = '/home/u/.aom-runner';
const SCRATCH = `${ROOT}/agents/devops/scratch`;
const scanCfg: GuardConfig = {
  sessionRef: 'shift-1',
  kind: 'shift',
  deleteRoots: deleteRootsFor(ROOT, '/tmp'),
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  readOnlyScan: true,
};
const allowed = (line: string) => classifyCommand(line, scanCfg, SCRATCH).decision === 'allowed';

const builtin = getBuiltinRole('devops');
if (!builtin) throw new Error('no built-in DevOps role');

const scanBody = (area: 'run' | 'deploy') => ({
  area,
  projectKey: 'WEB',
  projectName: 'Website',
  repos: [
    {
      repoId: '0190a1b2-0000-7000-8000-000000000001',
      name: 'web',
      remoteUrlNormalized: 'github.com/acme/web',
    },
  ],
  runInstructions: 'Use pnpm.',
  repoInstructions: [],
  currentPlan: null,
  note: 'The app is in web/.',
});

/** A DevOps request with the built-in DevOps role (under `roleKey`), as a scan of `scanKind` or a plain request. */
function request(scanKind: 'run_scan' | 'deploy_scan' | null, roleKey = 'devops'): ShiftStartMsg {
  const base = makeDevopsStart({ summary: 'Scan with DevOps' }) as Record<string, any>;
  const brief = base.brief as ShiftBrief;
  return {
    ...base,
    brief: {
      ...brief,
      role: {
        ...brief.role,
        key: roleKey,
        instructions: builtin?.instructions ?? '',
        coreRules: builtin?.coreRules ?? [],
      },
    },
    devops: {
      ...base.devops,
      // the server always sends a scan with its body (brief.ts fails a scan it cannot prepare)
      ...(scanKind ? { scanKind, scan: scanBody(scanKind === 'run_scan' ? 'run' : 'deploy') } : {}),
    },
  } as unknown as ShiftStartMsg;
}

/** A self-hosted git server's clone: the prompt of a plain request tells the agent to use the broker for it. */
const CLONES = [{ projectKey: 'WEB', repo: 'web', dir: '/home/u/src/web', endpoint: '10.0.0.5:22' }];

const fullText = (msg: ShiftStartMsg): string => {
  const { instructions, prompt } = shiftTexts(msg, msg.brief, CLONES);
  return [instructions, prompt, scanBoxNote('/tmp/x')].join('\n\n');
};

/** Every `aom <word> [<word>]` the text names. */
const mentions = (text: string): string[] =>
  [...text.matchAll(/\baom ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)].map((m) =>
    m[2] ? `${m[1]} ${m[2]}` : `${m[1]}`,
  );

/** A mention passes when the scan guard allows it with its second word, or as a one-word command. */
const refusedMentions = (text: string): string[] =>
  [...new Set(mentions(text))].filter((m) => !allowed(`aom ${m}`) && !allowed(`aom ${m.split(' ')[0]}`));

const MUST_BE_GONE = [
  'devops-approval',
  'repo create',
  'hygiene run',
  'git connect',
  'git status',
  'card comment',
  'run',
];

describe('the full prompt of a read-only scan names only commands the scan guard allows', () => {
  it('the commands that must be gone are refused by the scan guard', () => {
    for (const c of MUST_BE_GONE) expect(allowed(`aom ${c}`), c).toBe(false);
  });

  for (const [scanKind, roleKey] of [
    ['run_scan', 'devops'],
    ['deploy_scan', 'devops'],
    ['run_scan', 'ops-engineer'],
  ] as const) {
    it(`${scanKind}, role ${roleKey}`, () => {
      const msg = request(scanKind, roleKey);
      expect(isReadOnlyScan(msg)).toBe(true);
      const text = fullText(msg);
      expect(refusedMentions(text)).toEqual([]);
      for (const c of MUST_BE_GONE) expect(text).not.toMatch(new RegExp(`\\baom ${c}\\b(?!-)`));
      for (const t of DEVOPS_SCAN_DROP) expect(text).not.toContain(`## ${t}`);
      expect(text).toContain('## Asking a question');
      expect(text).toContain('aom devops-question --text');
    });
  }

  it('a DevOps request that is not a scan keeps the whole role text', () => {
    const msg = request(null);
    expect(isReadOnlyScan(msg)).toBe(false);
    const { instructions } = shiftTexts(msg, msg.brief);
    expect(instructions).toContain(builtin.instructions);
    for (const c of [
      'devops-approval',
      'repo create',
      'git connect',
      'card comment',
      'run info',
    ])
      expect(instructions).toContain(`aom ${c}`);
    expect(instructions).toContain('## Repository hygiene');
    // and the check above would catch them
    expect(refusedMentions(instructions).length).toBeGreaterThan(3);
    expect(shiftTexts(msg, msg.brief, CLONES).prompt).toContain('aom git fetch --repo');
  });
});
