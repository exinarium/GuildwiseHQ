import { describe, expect, it } from 'vitest';
import {
  AppChecksSchema,
  AppLinkFileSchema,
  checkIdOf,
  FixRequestSchema,
  fixIdsFor,
  groupChecks,
  PREFLIGHT_CHECK_IDS,
  PREFLIGHT_FIX_IDS,
  PREFLIGHT_FIXES,
  type PreflightCheck,
  PreflightFixSchema,
  resolveFix,
  resolveFixes,
  SETUP_STEPS,
} from '../src/index.ts';

const rec = (id: string, state: PreflightCheck['state'] = 'ok', fixId?: string): PreflightCheck => ({
  id,
  title: id,
  detail: `${id} detail`,
  state,
  ...(fixId ? { fixId } : {}),
});

describe('the fix registry', () => {
  it('names every fix id a record may carry, and every entry is valid', () => {
    for (const id of PREFLIGHT_FIX_IDS) expect(PREFLIGHT_FIXES[id]?.id).toBe(id);
    for (const fix of Object.values(PREFLIGHT_FIXES)) expect(PreflightFixSchema.parse(fix)).toEqual(fix);
  });

  it('resolves a fix as available only on a listed platform and never for manual fixes', () => {
    expect(resolveFix('install-pdf-renderer', 'linux')).toEqual({ runAs: 'runner', available: true });
    expect(resolveFix('install-pdf-renderer', 'win32')).toEqual({ runAs: 'runner', available: false });
    expect(resolveFix('userns-bwrap', 'linux')).toEqual({ runAs: 'admin', available: true });
    expect(resolveFix('sign-in-ai', 'linux')).toEqual({ runAs: 'manual', available: false });
    expect(resolveFix('no-such-fix', 'linux')).toBeUndefined();
  });

  it('resolves the fixes the records name, once each', () => {
    const fixes = resolveFixes(
      [
        rec('pdf-renderer', 'failed', 'install-pdf-renderer'),
        rec('yt-dlp', 'failed', 'install-pdf-renderer'),
        rec('git'),
      ],
      'darwin',
    );
    expect(fixes).toEqual({ 'install-pdf-renderer': { runAs: 'runner', available: true } });
  });

  it('splits ids by the account allowed to run them', () => {
    expect(fixIdsFor('runner', ['install-yt-dlp', 'userns-bwrap', 'nope'])).toEqual({
      allowed: ['install-yt-dlp'],
      refused: ['userns-bwrap', 'nope'],
    });
    expect(fixIdsFor('admin', ['userns-bwrap', 'set-up-docker']).allowed).toEqual([
      'userns-bwrap',
      'set-up-docker',
    ]);
  });
});

describe('the setup steps', () => {
  it('only name known check ids and list the six drawn steps in order', () => {
    expect(SETUP_STEPS.map((s) => s.id)).toEqual([
      'computer',
      'separation',
      'private-space',
      'safety',
      'passkey',
      'connected',
    ]);
    for (const step of SETUP_STEPS) for (const id of step.checks) expect(PREFLIGHT_CHECK_IDS).toContain(id);
  });

  it('groups records under steps and puts the rest, instances included, under more checks in order', () => {
    const grouped = groupChecks([
      rec('node'),
      rec('claude-cli'),
      rec('sandbox', 'failed'),
      rec('repo-broken:web', 'failed'),
      rec('server-ca'),
    ]);
    expect(grouped.steps.find((s) => s.id === 'computer')?.checks.map((c) => c.id)).toEqual(['node']);
    expect(grouped.steps.find((s) => s.id === 'private-space')?.checks.map((c) => c.id)).toEqual(['sandbox']);
    expect(grouped.steps.find((s) => s.id === 'connected')?.checks.map((c) => c.id)).toEqual(['server-ca']);
    expect(grouped.more.map((c) => c.id)).toEqual(['claude-cli', 'repo-broken:web']);
    expect(checkIdOf('pairing-server:acme')).toBe('pairing-server');
  });
});

describe('the app API schemas', () => {
  it('accept a checks answer and refuse a bad fix id or link token', () => {
    expect(
      AppChecksSchema.parse({
        report: { version: 1, checks: [rec('node')] },
        fixes: { 'install-yt-dlp': { runAs: 'runner', available: true } },
      }).report.checks,
    ).toHaveLength(1);
    expect(FixRequestSchema.safeParse({ ids: ['../etc'] }).success).toBe(false);
    expect(FixRequestSchema.safeParse({ ids: [] }).success).toBe(false);
    expect(
      AppLinkFileSchema.safeParse({ version: 1, port: 47700, token: 'short', instance: null }).success,
    ).toBe(false);
    expect(
      AppLinkFileSchema.safeParse({ version: 1, port: 80, token: 'a'.repeat(43), instance: null }).success,
    ).toBe(false);
  });
});
