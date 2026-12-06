import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_CHANGE_PATHS_MAX, type RoutedE2eChange, type ShiftBrief } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * Routing a refused builder spec edit through the supervisor: ShiftSupervisor.submit -> routeRefusedE2e ->
 * routeRefusedE2eEdit, with a real worktree and the scripted agent posting its handoff to the shift's local API.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const SPEC = 'e2e/x.spec.ts';
const ORIGINAL = "test('x', () => {\n  run({ allowDocker: true });\n});\n";
const EDITED = "test('x', () => {\n  run({});\n});\n";
const OUTCOMES: ShiftBrief['shift']['outcomes'] = [
  { id: 'handoff', label: 'Hand off for review', kind: 'success', data: 'buildHandoff' },
];
const EVIDENCE = {
  buildEvidence: {
    commands: [
      { kind: 'build', command: 'mock build', status: 'passed', result: 'ok' },
      { kind: 'test', command: 'mock tests', status: 'passed', result: '3 passed' },
    ],
  },
};
type Post = { status: number; json: Record<string, any> };

const write = (root: string, rel: string, content: string) => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), content);
};

/** main holds the specs; the builder edits every one of them (a dead key) and a product file, commits and hands off. */
async function builderEdits(specs: readonly string[], requirements: string) {
  const repo = makeRepo();
  for (const p of specs) write(repo.clone, p, ORIGINAL);
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-q', '-m', 'specs']);
  sh(repo.clone, 'git', ['push', '-q', 'origin', 'main']);
  const seen: { post?: Post; cwd?: string } = {};
  const adapter = new ScriptedAdapter(async (i, ctl) => {
    seen.cwd = i.cwd;
    for (const p of specs) write(i.cwd, p, EDITED);
    write(i.cwd, 'src/app.ts', 'product change\n');
    sh(i.cwd, 'git', ['add', '-A']);
    execFileSync('git', ['commit', '-q', '-m', 'remove the dead key'], { cwd: i.cwd });
    seen.post = await ctl.post('/v1/report', {
      report: { kind: 'outcome', outcomeId: 'handoff', note: 'done', data: EVIDENCE },
    });
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
  await h.runShift({ stage: 'build', outcomes: OUTCOMES, fields: { requirements } });
  const reports = h.server.of('shift.report');
  const routed = reports.filter(
    (r) =>
      (r.report as { kind: string }).kind === 'comment' && (r.e2eChanges as unknown[] | undefined)?.length,
  );
  const outcomes = reports.filter((r) => (r.report as { kind: string }).kind === 'outcome');
  return { post: seen.post, cwd: seen.cwd as string, routed, outcomes };
}

describe('ShiftSupervisor routes a refused builder spec edit', () => {
  it('routed: the spec the card names is left out of the branch, the entry goes to the server, the handoff is accepted', async () => {
    const out = await builderEdits([SPEC], `- Remove the dead \`allowDocker\` key from ${SPEC}`);
    expect(out.post?.json.accepted).toBe(true);
    expect(out.routed).toHaveLength(1);
    const entries = out.routed[0]?.e2eChanges as RoutedE2eChange[];
    expect(entries).toEqual([
      expect.objectContaining({ paths: [SPEC], change: expect.stringContaining('allowDocker') }),
    ]);
    // the builder's spec edit is out of the branch; the product change stays
    expect(String(sh(out.cwd, 'git', ['show', `HEAD:${SPEC}`])).trim()).toBe(ORIGINAL.trim());
    expect(readFileSync(join(out.cwd, SPEC), 'utf8')).toBe(ORIGINAL);
    expect(readFileSync(join(out.cwd, 'src/app.ts'), 'utf8')).toBe('product change\n');
    expect(out.outcomes).toHaveLength(1);
  }, 90_000);

  it('refused: a spec the card does not name keeps the plain builder_edited_e2e refusal and nothing is recorded', async () => {
    const out = await builderEdits([SPEC], '- Change the server only.');
    expect(out.post?.json.accepted).toBe(false);
    expect(String(out.post?.json.error)).toContain('builder_edited_e2e');
    expect(out.routed).toEqual([]);
    expect(out.outcomes).toEqual([]);
    expect(readFileSync(join(out.cwd, SPEC), 'utf8')).toBe(EDITED);
  }, 90_000);

  it('refused before any restore: a routed group with more paths than an entry holds', async () => {
    const specs = Array.from({ length: E2E_CHANGE_PATHS_MAX + 1 }, (_, i) => `e2e/many/s${i}.spec.ts`);
    const out = await builderEdits(specs, `- Remove the dead key from ${specs.join(', ')}`);
    expect(out.post?.json.accepted).toBe(false);
    expect(String(out.post?.json.error)).toContain('builder_edited_e2e');
    expect(out.routed).toEqual([]);
    // nothing was restored: every spec still holds the builder's edit, in the tree and in HEAD
    for (const p of specs) {
      expect(readFileSync(join(out.cwd, p), 'utf8')).toBe(EDITED);
      expect(String(sh(out.cwd, 'git', ['show', `HEAD:${p}`])).trim()).toBe(EDITED.trim());
    }
    expect(String(sh(out.cwd, 'git', ['log', '--format=%s', '-1']))).toContain('remove the dead key');
  }, 90_000);
});
