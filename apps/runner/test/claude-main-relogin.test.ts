import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAIN_ACCOUNT } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AccountCredential,
  ClaudeAccountRegistry,
  recheckMainUsage,
} from '../src/adapters/claude-accounts.ts';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import type { UsageProbeResult } from '../src/adapters/claude-usage-limit.ts';
import { type ClaudeAccountConfig, ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const OAUTH = { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 } };
const HOUR = 3_600_000;

let bump = 0;
/** Writes a credentials file with a fresh, strictly later mtime each time (a new sign-in). */
const writeCreds = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, '.credentials.json');
  writeFileSync(f, JSON.stringify(OAUTH));
  bump += 5000;
  const t = new Date(Date.now() + bump);
  utimesSync(f, t, t);
  return f;
};

function setup(
  opts: { limitedUntil?: string; accounts?: ClaudeAccountConfig[]; main?: () => AccountCredential } = {},
) {
  const home = tmp('aom-relogin-home-');
  const root = tmp('aom-relogin-root-');
  const stateFile = join(root, 'claude-accounts-state.json');
  const mainDir = join(home, '.claude');
  writeCreds(mainDir);
  if (opts.limitedUntil)
    writeFileSync(stateFile, JSON.stringify({ main: { limitedUntil: opts.limitedUntil } }));
  const make = () =>
    new ClaudeAccountRegistry({
      home,
      root,
      stateFile,
      accounts: () => opts.accounts ?? [],
      mainCredential: opts.main ?? (() => ({ authMode: 'default' })),
      zone: 'UTC',
    });
  const state = () =>
    existsSync(stateFile)
      ? (JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, { limitedUntil?: string }>)
      : {};
  return { home, root, stateFile, mainDir, make, state };
}

const future = (ms: number) => new Date(Date.now() + ms).toISOString();

describe('main sign-in watch (pollMainUsage)', () => {
  it('an unchanged credentials file never asks for a probe, also after a restart; the limit stays', () => {
    const until = future(2 * HOUR);
    const t = setup({ limitedUntil: until });
    const reg = t.make();
    expect(reg.main.usage.state).toBe('limited');
    for (let i = 0; i < 4; i++) expect(reg.pollMainUsage()).toBe(false);
    // restart over the same state file and the same credentials file
    const reg2 = t.make();
    expect(reg2.main.usage.limitedUntil).toBe(until);
    for (let i = 0; i < 3; i++) expect(reg2.pollMainUsage()).toBe(false);
    expect(reg2.main.usage.state).toBe('limited');
    expect(t.state().main?.limitedUntil).toBe(until);
  });

  it('a new sign-in while limited asks for one probe, once per change', () => {
    const t = setup({ limitedUntil: future(2 * HOUR) });
    const reg = t.make();
    writeCreds(t.mainDir);
    expect(reg.pollMainUsage()).toBe(true);
    expect(reg.pollMainUsage()).toBe(false);
    expect(reg.pollMainUsage()).toBe(false);
    writeCreds(t.mainDir);
    expect(reg.pollMainUsage()).toBe(true);
    expect(reg.pollMainUsage()).toBe(false);
  });

  it('a change while main is not limited asks for no probe and changes nothing', () => {
    const t = setup();
    const reg = t.make();
    writeCreds(t.mainDir);
    expect(reg.pollMainUsage()).toBe(false);
    expect(reg.main.usage.state).toBe('ok');
    expect(reg.main.auth.state).toBe('ok');
    expect(t.state()).toEqual({});
  });

  it('a token main is not a machine login: a change of the file asks for no probe', () => {
    const t = setup({
      limitedUntil: future(2 * HOUR),
      main: () => ({ authMode: 'oauth', oauthToken: 'MAIN-TOKEN' }),
    });
    const reg = t.make();
    writeCreds(t.mainDir);
    expect(reg.pollMainUsage()).toBe(false);
    expect(reg.main.usage.state).toBe('limited');
  });

  it('a lost file asks for nothing; its return is a change', () => {
    const t = setup({ limitedUntil: future(2 * HOUR) });
    const reg = t.make();
    rmSync(join(t.mainDir, '.credentials.json'));
    expect(reg.pollMainUsage()).toBe(false);
    expect(reg.pollMainUsage()).toBe(false);
    writeCreds(t.mainDir);
    expect(reg.pollMainUsage()).toBe(true);
  });

  it("the runner's own Make-main swap is not a sign-in: no probe, the limit moves with the login", () => {
    const t = setup({ accounts: [{ key: 'work', source: 'config_dir' }] });
    const workDir = join(t.home, '.claude-gw-work');
    writeCreds(workDir);
    const reg = t.make();
    const workUntil = future(3 * HOUR);
    reg.get('work')?.usage.markLimited(new Date(workUntil));
    // the swap renames the login files into place, then moves the states
    writeCreds(t.mainDir);
    writeCreds(workDir);
    reg.swapStates(MAIN_ACCOUNT, 'work');
    expect(reg.main.usage.limitedUntil).toBe(workUntil);
    expect(reg.pollMainUsage()).toBe(false);
    expect(reg.poll()).toEqual([]);
    expect(reg.main.usage.state).toBe('limited');
  });

  it('rebaselineMain absorbs a rewrite of the file (a token refresh by the probe itself)', () => {
    const t = setup({ limitedUntil: future(2 * HOUR) });
    const reg = t.make();
    writeCreds(t.mainDir);
    reg.rebaselineMain();
    expect(reg.pollMainUsage()).toBe(false);
  });
});

describe('usage check after a new main sign-in (adapter probe, state file)', () => {
  let prevSmoke: string | undefined;
  beforeEach(() => {
    prevSmoke = process.env.AOM_CLAUDE_SMOKE;
    process.env.AOM_CLAUDE_SMOKE = '1';
  });
  afterEach(() => {
    if (prevSmoke === undefined) delete process.env.AOM_CLAUDE_SMOKE;
    else process.env.AOM_CLAUDE_SMOKE = prevSmoke;
  });

  const rig = (answer: () => Promise<UsageProbeResult>) => {
    const oldUntil = future(2 * HOUR);
    const t = setup({ limitedUntil: oldUntil });
    const reg = t.make();
    let calls = 0;
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({ bin: 'claude', sandbox: 'off' }),
      undefined,
      {
        accounts: reg,
        usageProbe: () => {
          calls++;
          return answer();
        },
      },
    );
    const logs: { level: 'info' | 'warn'; msg: string }[] = [];
    const log = {
      info: (msg: string) => logs.push({ level: 'info', msg }),
      warn: (msg: string) => logs.push({ level: 'warn', msg }),
    };
    const changed: string[] = [];
    reg.onChange((a) => changed.push(a.key));
    const tick = () => recheckMainUsage(reg, () => adapter.probeUsage(MAIN_ACCOUNT), log);
    return { t, reg, oldUntil, tick, logs, changed, calls: () => calls };
  };

  it('the new login has usage left: the limit is cleared at once, in memory and in the state file, and reported', async () => {
    const r = rig(async () => ({ state: 'ok' }));
    expect(r.t.state().main?.limitedUntil).toBe(r.oldUntil);
    expect(await r.tick()).toBe('skipped');
    expect(r.calls()).toBe(0);
    writeCreds(r.t.mainDir);
    expect(await r.tick()).toBe('ok');
    expect(r.calls()).toBe(1);
    expect(r.reg.main.usable).toBe(true);
    expect(r.reg.main.usage.limitedUntil).toBeUndefined();
    expect(r.reg.main.info()).toMatchObject({ usage: 'ok' });
    expect(r.reg.anyUsable()).toBe(true);
    expect(r.t.state().main).toBeUndefined();
    expect(r.changed).toContain(MAIN_ACCOUNT);
    // no further probe while the file stays as it is
    expect(await r.tick()).toBe('skipped');
    expect(await r.tick()).toBe('skipped');
    expect(r.calls()).toBe(1);
  });

  it('the new login is limited too: still paused, with the new reset time stored and reported', async () => {
    const newUntil = new Date(Date.now() + 5 * HOUR);
    const r = rig(async () => ({ state: 'limited', hit: { until: newUntil, parsed: true } }));
    writeCreds(r.t.mainDir);
    expect(await r.tick()).toBe('limited');
    expect(r.calls()).toBe(1);
    expect(r.reg.main.usage.state).toBe('limited');
    expect(r.reg.main.usage.limitedUntil).toBe(newUntil.toISOString());
    expect(r.reg.main.info().limitedUntil).toBe(newUntil.toISOString());
    expect(r.t.state().main?.limitedUntil).toBe(newUntil.toISOString());
    expect(r.reg.anyUsable()).toBe(false);
  });

  it('a probe that cannot tell keeps the old limit and logs it', async () => {
    const r = rig(async () => ({ state: 'unknown' }));
    writeCreds(r.t.mainDir);
    expect(await r.tick()).toBe('unknown');
    expect(r.reg.main.usage.limitedUntil).toBe(r.oldUntil);
    expect(r.t.state().main?.limitedUntil).toBe(r.oldUntil);
    expect(r.logs.some((l) => l.level === 'warn' && l.msg.includes('could not be checked'))).toBe(true);
    // tried again only on the next change
    expect(await r.tick()).toBe('skipped');
    expect(r.calls()).toBe(1);
  });

  it('a probe that throws keeps the old limit and logs the failure', async () => {
    const r = rig(async () => {
      throw new Error('network down');
    });
    writeCreds(r.t.mainDir);
    expect(await r.tick()).toBe('failed');
    expect(r.calls()).toBe(1);
    expect(r.reg.main.usage.state).toBe('limited');
    expect(r.reg.main.usage.limitedUntil).toBe(r.oldUntil);
    expect(r.t.state().main?.limitedUntil).toBe(r.oldUntil);
    expect(r.logs.some((l) => l.level === 'warn' && l.msg.includes('network down'))).toBe(true);
    expect(await r.tick()).toBe('skipped');
    // the next sign-in tries again
    writeCreds(r.t.mainDir);
    expect(await r.tick()).toBe('failed');
    expect(r.calls()).toBe(2);
  });

  it('a credentials change while main is not limited runs no probe', async () => {
    const r = rig(async () => ({ state: 'ok' }));
    r.reg.main.usage.markOk();
    r.changed.length = 0;
    writeCreds(r.t.mainDir);
    expect(await r.tick()).toBe('skipped');
    expect(r.calls()).toBe(0);
    expect(r.changed).toEqual([]);
  });
});
