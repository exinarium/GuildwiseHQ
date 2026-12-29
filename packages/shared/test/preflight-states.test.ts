import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AppChecksSchema,
  fixCommandOf,
  fixHintOf,
  fixWebPathOf,
  InstallerCheckReportSchema,
  InstallerCheckSchema,
  isQuietState,
  OrgHealthResponseSchema,
  PREFLIGHT_FIX_IDS,
  PREFLIGHT_FIX_WEB_PATH,
  PREFLIGHT_FIXES,
  PREFLIGHT_STATES,
  PREFLIGHT_STATES_FEATURE,
  PREFLIGHT_STATES_V1,
  PreflightCheckSchema,
  PreflightReportSchema,
  preflightFixHints,
  RUNNER_COMMAND_HELP,
  unknownRunnerHint,
  v1Report,
  v1StateOf,
  worstState,
} from '../src/index.ts';

const at = '2026-12-27T10:00:00.000Z';

describe('preflight states (optional and warning)', () => {
  it('adds optional and warning after the v1 states', () => {
    expect(PREFLIGHT_STATES).toEqual([...PREFLIGHT_STATES_V1, 'optional', 'warning']);
    expect(PREFLIGHT_STATES_FEATURE).toBe('preflight-states:2');
  });

  it('accepts the new states and still reads a v1 record unchanged', () => {
    for (const state of ['optional', 'warning'] as const) {
      expect(
        PreflightCheckSchema.parse({ id: 'repos', title: 'Repositories', detail: 'x', state }).state,
      ).toBe(state);
    }
    const v1 = { id: 'git', title: 'Git', detail: '2.4', state: 'needs_you', fixId: 'sign-in-ai' };
    expect(PreflightCheckSchema.parse(v1)).toEqual(v1);
  });

  it('reads an unknown state from a newer runner as optional, never as a problem', () => {
    const r = PreflightCheckSchema.parse({ id: 'git', title: 'Git', detail: '', state: 'later' });
    expect(r.state).toBe('optional');
    expect(isQuietState(r.state)).toBe(true);
    expect(InstallerCheckReportSchema.parse({ id: 'git', state: 'later' }).state).toBe('optional');
    expect(InstallerCheckSchema.parse({ id: 'git', title: 'G', detail: '', state: 'later', at }).state).toBe(
      'optional',
    );
    expect(InstallerCheckReportSchema.parse({ id: 'git', state: 'fixed' }).state).toBe('fixed');
    expect(InstallerCheckReportSchema.parse({ id: 'docker-daemon', state: 'optional' }).state).toBe(
      'optional',
    );
  });

  it('maps to v1 for older readers: optional is ok, warning is needs_you', () => {
    expect(v1StateOf('optional')).toBe('ok');
    expect(v1StateOf('warning')).toBe('needs_you');
    for (const s of PREFLIGHT_STATES_V1) expect(v1StateOf(s)).toBe(s);
    const report = PreflightReportSchema.parse({
      version: 1,
      checks: [
        { id: 'docker-daemon', title: 'Docker', detail: 'Off', state: 'optional' },
        { id: 'sandbox', title: 'Sandbox', detail: 'off', state: 'warning' },
        { id: 'git', title: 'Git', detail: '', state: 'failed' },
      ],
    });
    // A reader with the v1 enum only (an older server or desktop app).
    const OldSchema = z.object({
      version: z.literal(1),
      checks: z.array(z.object({ id: z.string(), state: z.enum(PREFLIGHT_STATES_V1) }).passthrough()),
    });
    expect(OldSchema.safeParse(report).success).toBe(false);
    const old = OldSchema.parse(v1Report(report));
    expect(old.checks.map((c) => c.state)).toEqual(['ok', 'needs_you', 'failed']);
  });

  it('never ranks optional above ok, and warning sits between waiting and needs_you', () => {
    expect(isQuietState(worstState(['ok', 'optional']))).toBe(true);
    expect(isQuietState(worstState(['optional']))).toBe(true);
    expect(worstState(['optional', 'warning', 'waiting'])).toBe('warning');
    expect(worstState(['warning', 'needs_you'])).toBe('needs_you');
    expect(isQuietState('warning')).toBe(false);
    expect(isQuietState('needs_you')).toBe(false);
  });
});

const k = (s: string): string => `guildwise-runner-uat ${s}`;

describe('fix commands and pages', () => {
  it('has a hint and a web page for every fix id', () => {
    for (const id of PREFLIGHT_FIX_IDS) {
      expect(preflightFixHints(k)[id]).toBeTruthy();
      expect(PREFLIGHT_FIX_WEB_PATH[id]).toMatch(/^\//);
      expect(PREFLIGHT_FIXES[id]).toBeDefined();
    }
  });

  it('gives the runner or admin command where it runs, and the hint for manual fixes', () => {
    expect(fixCommandOf('install-yt-dlp', 'darwin', k)).toBe('guildwise-runner-uat fix install-yt-dlp');
    expect(fixCommandOf('set-up-docker', 'linux', k)).toBe('sudo guildwise-admin fix set-up-docker');
    expect(fixCommandOf('sign-in-ai', 'darwin', k)).toBe('run guildwise-runner-uat connect ai --terminal');
    expect(fixCommandOf('nope', 'linux', k)).toBeUndefined();
    expect(fixWebPathOf('create-approval-passkey', 'c1')).toBe('/settings/computers/c1/approvals');
    expect(fixWebPathOf('nope', 'c1')).toBeUndefined();
  });

  it("writes that computer's own runner command in every runner fix hint", () => {
    const full = (s: string): string =>
      `sudo -u guildwise-runner-uat -H /home/guildwise-runner-uat/.local/bin/guildwise-runner ${s}`;
    expect(preflightFixHints(full)).toMatchObject({
      'install-pdf-renderer': `run ${full('fix install-pdf-renderer')}`,
      'install-yt-dlp': `run ${full('fix install-yt-dlp')}`,
      'free-disk-space': `free some disk space, then run ${full('doctor')}`,
      'connect-code-hosting': `run ${full('connect github --terminal')}`,
      'sign-in-ai': `run ${full('connect ai --terminal')}`,
      'install-ai-runtime': `run ${full('connect ai --terminal')}`,
      'trust-approval-passkey': `run ${full('passkey trust')}`,
      'userns-bwrap': 'run sudo guildwise-admin fix userns-bwrap',
      'add-ssh-key':
        "add this computer's SSH key to your code host, or connect it under Settings > Code hosting.",
    });
    expect(fixHintOf('trust-approval-passkey', k)).toBe('run guildwise-runner-uat passkey trust');
    expect(fixHintOf('nope', k)).toBeUndefined();
    expect(fixHintOf('toString', k)).toBeUndefined();
  });

  it('shows the placeholder and the help line where the command is not known', () => {
    expect(fixCommandOf('sign-in-ai', 'darwin', unknownRunnerHint)).toBe(
      `run <runner command> connect ai --terminal (${RUNNER_COMMAND_HELP})`,
    );
    expect(fixCommandOf('install-yt-dlp', 'linux', unknownRunnerHint)).toBe(
      `<runner command> fix install-yt-dlp (${RUNNER_COMMAND_HELP})`,
    );
    for (const hint of Object.values(preflightFixHints(unknownRunnerHint)))
      expect(hint).not.toMatch(/guildwise-runner (fix|doctor|connect|passkey)/);
  });
});

describe('response schemas with the lenient state read can be encoded (the server writes responses with zod encode)', () => {
  const check = (state: string) => ({ id: 'docker-daemon', title: 'Docker', detail: 'Off.', state });

  it('OrgHealthResponseSchema encodes a computer with a stored report', () => {
    const body = {
      computers: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          name: 'Desk',
          platform: 'darwin',
          mine: true,
          canManage: true,
          ownerName: 'Owner',
          cloudKind: null,
          connected: true,
          lastSeenAt: at,
          runnerVersion: '1.12.0',
          preflight: {
            checkedAt: at,
            checks: [check('optional'), check('warning'), check('needs_you'), check('ok')],
          },
          preflightSupport: 'yes',
          check: { state: 'idle', requestedAt: null },
          agentsWorking: 0,
          agentCount: 1,
          waiting: null,
        },
      ],
      devices: { phones: 0, watches: 0 },
    };
    const decoded = OrgHealthResponseSchema.parse(body);
    const encoded = z.encode(OrgHealthResponseSchema, decoded);
    expect(encoded.computers[0]?.preflight?.checks.map((c) => c.state)).toEqual([
      'optional',
      'warning',
      'needs_you',
      'ok',
    ]);
  });

  it('PreflightReportSchema, AppChecksSchema and InstallerCheckSchema encode, and decoding stays lenient', () => {
    const report = PreflightReportSchema.parse({ version: 1, checks: [check('optional'), check('newer')] });
    expect(report.checks.map((c) => c.state)).toEqual(['optional', 'optional']);
    expect(z.encode(PreflightReportSchema, report)).toEqual(report);
    const app = AppChecksSchema.parse({ report, fixes: {} });
    expect(z.encode(AppChecksSchema, app)).toEqual(app);
    const line = InstallerCheckSchema.parse({ ...check('fixed'), at });
    expect(z.encode(InstallerCheckSchema, line).state).toBe('fixed');
    expect(
      z.encode(InstallerCheckReportSchema, InstallerCheckReportSchema.parse({ id: 'git', state: 'later' })),
    ).toEqual({ id: 'git', state: 'optional' });
  });
});
