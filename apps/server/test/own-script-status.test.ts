import { describe, expect, it } from 'vitest';
import { ownScriptStatus } from '../src/delivery/environments.ts';
import { deployRefusalSummary } from '../src/delivery/runs.ts';

const PATH = 'deploy/gwp/deploy-uat.sh';
const SHA = 'a'.repeat(64);
const recipe = (over: Record<string, unknown> = {}) => ({
  parsed: { environments: [{ name: 'uat', ownScript: { path: PATH, sha256: SHA } }, { name: 'live' }] },
  lint: [],
  approved_at: '2026-12-01T10:00:00Z',
  ...over,
});
const refused = (summary: string, at = '2026-12-02T10:00:00Z') => ({
  env: 'uat',
  status: 'refused',
  summary,
  created_at: at,
});

describe('ownScriptStatus', () => {
  it('no pinned script: null; a pinned script with nothing wrong: no problem', () => {
    expect(ownScriptStatus(recipe(), 'live', [])).toBeNull();
    expect(ownScriptStatus(recipe(), 'uat', [])).toEqual({ path: PATH, sha256: SHA, problem: null });
  });

  it('the inspect lint says changed or missing', () => {
    const r = recipe({ lint: [{ code: 'own_script_changed', env: 'uat' }] });
    expect(ownScriptStatus(r, 'uat', [])?.problem).toBe('changed');
    const m = recipe({ lint: [{ code: 'own_script_missing', env: 'uat' }] });
    expect(ownScriptStatus(m, 'uat', [])?.problem).toBe('missing');
  });

  it('the last deploy was refused for a changed script after the approval; an older refusal does not count', () => {
    const text = `refused: script changed since approval, approve again (${PATH})`;
    expect(ownScriptStatus(recipe(), 'uat', [refused(text)])?.problem).toBe('changed');
    expect(ownScriptStatus(recipe(), 'uat', [refused(text, '2026-11-30T10:00:00Z')])?.problem).toBeNull();
    const gone = `refused: the deploy script ${PATH} is not in the vault any more: pick it again and approve`;
    expect(ownScriptStatus(recipe(), 'uat', [refused(gone)])?.problem).toBe('missing');
    const ok = { env: 'uat', status: 'succeeded', summary: 'deployed', created_at: '2026-12-03T10:00:00Z' };
    expect(ownScriptStatus(recipe(), 'uat', [ok, refused(text)])?.problem).toBeNull();
  });

  it('reads exactly the summary applyDeployResult stores for the runner refusal codes', () => {
    expect(deployRefusalSummary(`script_changed:${PATH}`)).toBe(
      `refused: script changed since approval, approve again (${PATH})`,
    );
    expect(
      ownScriptStatus(recipe(), 'uat', [refused(deployRefusalSummary(`script_changed:${PATH}`))])?.problem,
    ).toBe('changed');
    expect(
      ownScriptStatus(recipe(), 'uat', [refused(deployRefusalSummary(`script_missing:${PATH}`))])?.problem,
    ).toBe('missing');
    // another script's refusal, or another refusal, is not this environment's problem
    expect(
      ownScriptStatus(recipe(), 'uat', [refused(deployRefusalSummary('script_changed:deploy/other.sh'))])
        ?.problem,
    ).toBeNull();
    expect(
      ownScriptStatus(recipe(), 'uat', [refused(deployRefusalSummary('missing_secret:X'))])?.problem,
    ).toBeNull();
    expect(deployRefusalSummary('hash_mismatch')).toBe('refused: hash_mismatch');
  });

  it('a refusal is answered once the recipe was rewritten after it (picked again and saved: a new bundle hash)', () => {
    const text = deployRefusalSummary(`script_changed:${PATH}`);
    const run = { ...refused(text), hash: 'h-old' };
    // the refused run was for the bundle the recipe still has: a new approval is needed
    expect(ownScriptStatus(recipe({ observed_hash: 'h-old' }), 'uat', [run])?.problem).toBe('changed');
    // the script was picked again at the same path with a new sha and saved: the card goes on to try and approve
    const repicked = recipe({
      observed_hash: 'h-new',
      parsed: { environments: [{ name: 'uat', ownScript: { path: PATH, sha256: 'b'.repeat(64) } }] },
    });
    expect(ownScriptStatus(repicked, 'uat', [run])).toEqual({
      path: PATH,
      sha256: 'b'.repeat(64),
      problem: null,
    });
    const gone = { ...refused(deployRefusalSummary(`script_missing:${PATH}`)), hash: 'h-old' };
    expect(ownScriptStatus(repicked, 'uat', [gone])?.problem).toBeNull();
    // a run without a stored hash keeps the earlier rule
    expect(ownScriptStatus(recipe({ observed_hash: 'h-new' }), 'uat', [refused(text)])?.problem).toBe(
      'changed',
    );
  });
});
