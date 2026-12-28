import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RuntimeInfo } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeAdapter } from '../src/adapters/types.ts';
import type { PreflightReporter } from '../src/doctor/reporter.ts';
import type { RecheckPart } from '../src/doctor/run.ts';
import { applyAccessChange, fileAccessStore, recordSignIn } from '../src/forge/github-access.ts';
import { runnerPaths } from '../src/paths.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, tmp, waitUntil } from './helpers.ts';

// The runner's own triggers: a sign-in or access change it sees runs the matching doctor check again at once.

const base = {
  version: 1 as const,
  checks: [
    { id: 'sandbox', title: 'Sandbox', detail: 'Ready.', state: 'ok' as const },
    { id: 'ai-runtime-sign-in', title: 'AI sign-in', detail: 'Old.', state: 'failed' as const },
    { id: 'git-host-sign-in', title: 'Code hosting', detail: 'Old.', state: 'failed' as const },
  ],
};

const RECORD_ID: Record<RecheckPart, string> = {
  'ai-sign-in': 'ai-runtime-sign-in',
  'git-host': 'git-host-sign-in',
};

/** Doctor checks that never touch the machine: the full run gives `base`, a part run a fresh `ok` record. */
const preflight = {
  evaluate: async () => base,
  evaluatePart: async (part: RecheckPart) => ({
    id: RECORD_ID[part],
    title: part,
    detail: 'Signed in.',
    state: 'ok' as const,
  }),
};

interface Internals {
  preflight: PreflightReporter;
  adapters: Map<string, RuntimeAdapter>;
  reportRuntimes(): Promise<void>;
  reportGit(force: boolean): Promise<void>;
}
const internals = (h: Harness) => h.runner as unknown as Internals;

/** Replaces what the mock runtime reports, on top of its own capabilities. */
function overrideRuntime(h: Harness, over: () => Partial<RuntimeInfo>): void {
  const a = internals(h).adapters.get('mock');
  if (!a) throw new Error('no mock runtime');
  const own = a.capabilities.bind(a);
  a.capabilities = async () => ({ ...(await own()), ...over() }) as Awaited<ReturnType<typeof own>>;
}

const aiRechecks = (spy: { mock: { calls: [RecheckPart][] } }) =>
  spy.mock.calls.filter(([p]) => p === 'ai-sign-in').length;

const partialReports = (h: Harness, id: string) =>
  h.server.of('preflight.report').filter((m) => (m as { rechecked?: string[] }).rechecked?.includes(id));

describe('runner: AI sign-in changes run the AI sign-in check again', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
    cleanupTmp();
  });

  it('a sign-in change in the runtimes report re-checks the AI sign-in once and sends the merged report', async () => {
    h = await startHarness({}, { preflight });
    const r = internals(h);
    await r.preflight.runOnce();
    const recheck = vi.spyOn(r.preflight, 'recheck');
    let auth: 'ok' | 'expired' = 'expired';
    overrideRuntime(h, () => ({ auth }));
    await r.reportRuntimes(); // the first change sets the base
    recheck.mockClear();

    auth = 'ok'; // signed in
    await r.reportRuntimes();
    expect(aiRechecks(recheck)).toBe(1);

    await waitUntil(() => partialReports(h!, 'ai-runtime-sign-in').length > 0, 10_000, 'partial report');
    const sent = partialReports(h, 'ai-runtime-sign-in')[0] as unknown as typeof base;
    expect(sent.checks.find((c) => c.id === 'ai-runtime-sign-in')).toMatchObject({ state: 'ok' });
    // the other records stay as the full run left them
    expect(sent.checks.find((c) => c.id === 'git-host-sign-in')).toMatchObject({ detail: 'Old.' });
    expect(sent.checks.find((c) => c.id === 'sandbox')).toMatchObject({ state: 'ok' });

    auth = 'expired'; // signed out
    await r.reportRuntimes();
    expect(aiRechecks(recheck)).toBe(2);
  });

  it('a usage-limit or model change alone does not re-check the AI sign-in', async () => {
    h = await startHarness({}, { preflight });
    const r = internals(h);
    const recheck = vi.spyOn(r.preflight, 'recheck');
    let usage: 'ok' | 'limited' = 'ok';
    let models = ['a'];
    overrideRuntime(
      h,
      () => ({ usage, models: models.map((id) => ({ id, label: id })) }) as Partial<RuntimeInfo>,
    );
    await r.reportRuntimes();
    recheck.mockClear();

    usage = 'limited';
    await r.reportRuntimes();
    models = ['a', 'b'];
    await r.reportRuntimes();
    // the runtimes did change (they are reported), the sign-in did not
    await waitUntil(() => h!.server.of('runtimes.report').length >= 2, 10_000, 'runtimes reports');
    expect(aiRechecks(recheck)).toBe(0);
  });

  it('an unchanged runtimes report does not re-check', async () => {
    h = await startHarness({}, { preflight });
    const r = internals(h);
    const recheck = vi.spyOn(r.preflight, 'recheck');
    await r.reportRuntimes();
    await r.reportRuntimes();
    expect(aiRechecks(recheck)).toBe(0);
  });
});

describe('runner: code host changes run the git host check again', () => {
  let h: Harness | undefined;
  const prevGh = process.env.AOM_GH_BIN;
  beforeEach(() => {
    // a gh that is never signed in: no network, no real account
    const bin = join(tmp('fake-gh-'), 'gh');
    writeFileSync(bin, '#!/bin/sh\nexit 1\n');
    chmodSync(bin, 0o755);
    process.env.AOM_GH_BIN = bin;
  });
  afterEach(async () => {
    await h?.stop();
    h = undefined;
    if (prevGh === undefined) delete process.env.AOM_GH_BIN;
    else process.env.AOM_GH_BIN = prevGh;
    cleanupTmp();
  });

  const signIn = (dataDir: string) =>
    recordSignIn(fileAccessStore(runnerPaths(dataDir).root), 'github.com', { login: 'samlee', id: 42 }, [
      'samlee',
      'pawsome',
    ]);

  it('the first git report does not re-check; a later access change does, once', async () => {
    h = await startHarness({}, { preflight, gitReport: true });
    const r = internals(h);
    // the start-up report has run; from here on this test alone reports
    await h.server.waitFor('git.report', () => true, 10_000);
    const recheck = vi.spyOn(r.preflight, 'recheck');
    const gitRechecks = () => recheck.mock.calls.filter(([p]) => p === 'git-host').length;
    // a fresh runner state: this is the first report
    (h.runner as unknown as { lastGit: string | undefined }).lastGit = undefined;
    await r.reportGit(false);
    expect(gitRechecks()).toBe(0);

    // nothing changed: no report, no re-check
    await r.reportGit(false);
    expect(gitRechecks()).toBe(0);

    // a GitHub sign-in on this computer changes the access facts of the report
    signIn(h.dataDir);
    await r.reportGit(false);
    expect(gitRechecks()).toBe(1);

    // the default owner changes
    const store = fileAccessStore(runnerPaths(h.dataDir).root);
    expect(applyAccessChange(store, 'github.com', { defaultOwner: 'pawsome' }).ok).toBe(true);
    await r.reportGit(false);
    expect(gitRechecks()).toBe(2);
  });

  it('the github.access command re-checks the git host and a merged report reaches the server', async () => {
    h = await startHarness({}, { preflight, gitReport: true });
    const r = internals(h);
    await r.preflight.runOnce();
    signIn(h.dataDir);
    const recheck = vi.spyOn(r.preflight, 'recheck');
    h.server.send('command', {
      commandId: 'ga1',
      command: 'github.access',
      payload: { host: 'github.com', defaultOwner: 'pawsome' },
    });
    const res = await h.server.waitFor('command.result', (m) => m.commandId === 'ga1', 10_000);
    expect(res.ok).toBe(true);
    expect(recheck).toHaveBeenCalledWith('git-host');

    await waitUntil(() => partialReports(h!, 'git-host-sign-in').length > 0, 10_000, 'partial report');
    // the re-checks made close together are one check
    await new Promise((res) => setTimeout(res, 2000));
    expect(partialReports(h, 'git-host-sign-in')).toHaveLength(1);
    const sent = partialReports(h, 'git-host-sign-in')[0] as unknown as typeof base;
    expect(sent.checks.find((c) => c.id === 'git-host-sign-in')).toMatchObject({ state: 'ok' });
    expect(sent.checks.find((c) => c.id === 'ai-runtime-sign-in')).toMatchObject({ detail: 'Old.' });
  });
});
