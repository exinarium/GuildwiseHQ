import {
  commandForOutcome,
  DEVOPS_SCAN_COMMANDS,
  DEVOPS_SCAN_OUTCOMES,
  type DevopsScanCommandName,
  type DevopsShift,
  devopsBriefOutcomes,
  renderDevopsInstructions,
  type ServerToRunnerOf,
  type ShiftBrief,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';
import { isReadOnlyScan, SCAN_RPC_ALLOWED } from '../src/devops/requests.ts';

// The scan guard and the scan instructions read one shared list of what a read-only scan may run: every shared command
// passes the guard, and every command or outcome the scan instructions leave out is refused.

type ShiftStartMsg = ServerToRunnerOf<'shift.start'>;

const ROOT = '/home/u/.aom-runner';
const SCRATCH = `${ROOT}/agents/devops/scratch`;
const cfg: GuardConfig = {
  sessionRef: 'shift-1',
  kind: 'shift',
  deleteRoots: deleteRootsFor(ROOT, '/tmp'),
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  readOnlyScan: true,
};
const run = (command: string) => classifyCommand(command, cfg, SCRATCH);

/** One line per shared command; a new shared command needs a line here. */
const EXAMPLES: Record<DevopsScanCommandName, string> = {
  'setup propose': 'aom setup propose --area run --file proposal.json',
  'deploy probe': 'aom deploy probe --target test --dir /srv/app',
  'deploy status': 'aom deploy status --project WEB',
  'devops-done': 'aom devops-done --summary "found the compose file"',
  'devops-question': 'aom devops-question --text "which service is the app" --reason "A) web B) api"',
  repair: 'aom repair list',
};

const sharedNames = DEVOPS_SCAN_COMMANDS.map((c) => c.command as string);

/** Every `aom` command the instructions of a non-scan request name, without those of the shared scan list. */
function refusedVerbs(): string[] {
  const devops: DevopsShift = {
    requestId: '00000000-0000-4000-8000-000000000001',
    threadId: '00000000-0000-4000-8000-000000000001',
    summary: 'start the app',
    requestedBy: { kind: 'agent', id: '00000000-0000-4000-8000-000000000002', name: 'Ada' },
    card: { ref: 'WEB-12', title: 'Add login page', worktreePath: '/home/u/worktrees/WEB-12' },
    workstationName: 'Desk',
    access: { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: false },
    history: [],
    platformGuard: true,
  };
  const brief = {
    agent: { id: 'a', name: 'Atlas', seniority: 'senior' },
    role: { key: 'devops', name: 'DevOps', instructions: 'Do the request.', coreRules: [], skills: [] },
    standingOrders: [],
    shift: { kind: 'devops', outcomes: devopsBriefOutcomes(), maxShiftMinutes: 60 },
  } as unknown as ShiftBrief;
  const md = renderDevopsInstructions(brief, devops);
  const names = new Set(
    [...md.matchAll(/\baom ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)].map((m) =>
      m[2] ? `${m[1]} ${m[2]}` : (m[1] as string),
    ),
  );
  return [...names].filter((n) => !sharedNames.some((s) => n === s || n.startsWith(`${s} `)));
}

describe('the scan guard reads the shared scan list', () => {
  for (const c of DEVOPS_SCAN_COMMANDS) {
    it(`allows \`aom ${c.command}\``, () => {
      const line = EXAMPLES[c.command];
      expect(run(line).decision, JSON.stringify(run(line))).toBe('allowed');
    });
  }
  it('refuses the commands of the outcomes a scan may not report', () => {
    const refused = devopsBriefOutcomes().filter((o) => !DEVOPS_SCAN_OUTCOMES.includes(o.id));
    expect(refused.length).toBeGreaterThan(0);
    for (const o of refused) {
      const v = run(commandForOutcome(o));
      expect(v.decision, commandForOutcome(o)).toBe('refused');
      expect(v.rule).toBe('scan_read_only');
    }
  });
  it('refuses every other command the DevOps instructions name', () => {
    const verbs = refusedVerbs();
    expect(verbs).toEqual(
      expect.arrayContaining(['toolchain add', 'repo create', 'git status', 'git connect']),
    );
    for (const verb of verbs) {
      const v = run(`aom ${verb}`);
      expect(v.decision, verb).toBe('refused');
      expect(v.rule, verb).toBe('scan_read_only');
    }
  });
  it('the scan IPC allowlist is unchanged', () => {
    expect([...SCAN_RPC_ALLOWED].sort()).toEqual([
      'deploy.probe',
      'deploy.status',
      'devops.audit',
      'setup.propose',
    ]);
  });
  it('isReadOnlyScan: a devops request with a scan body or a scan kind', () => {
    const msg = (kind: string, devops?: Partial<DevopsShift>) =>
      ({ kind, devops }) as unknown as ShiftStartMsg;
    expect(isReadOnlyScan(msg('devops', { scanKind: 'run_scan' }))).toBe(true);
    expect(isReadOnlyScan(msg('devops', { scan: {} as DevopsShift['scan'] }))).toBe(true);
    expect(isReadOnlyScan(msg('devops', { scanKind: 'deploy_scan', scan: {} as DevopsShift['scan'] }))).toBe(
      true,
    );
    expect(isReadOnlyScan(msg('devops', {}))).toBe(false);
    expect(isReadOnlyScan(msg('devops'))).toBe(false);
    expect(isReadOnlyScan(msg('card', { scanKind: 'run_scan' }))).toBe(false);
  });
});
