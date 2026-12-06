import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ASSISTANT_PACK_CHECK_ARGV, ASSISTANT_PACK_COMMAND, IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  assistantPackApplies,
  outsidePack,
  packDriftLines,
  regenerateAssistantPack,
} from '../src/checks/assistant-pack.ts';
import { type CheckLaunch, capture, runHandoffChecks } from '../src/checks/run.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const GENERATOR = 'apps/server/scripts/build-assistant-pack.ts';
const ARTICLE = 'apps/web/src/help/articles/desk.md';
const PACK = 'apps/server/src/assistant/pack/topics/desk.md';

function write(dir: string, path: string, text: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

const withGenerator = () => {
  const wt = tmp('pack-wt-');
  write(wt, GENERATOR, '// generator\n');
  return wt;
};

/** A launch that runs a real shell script in place of the generator, and records what was launched. */
function launcher(script: string, calls: string[][] = []) {
  return async (argv: string[]): Promise<CheckLaunch> => {
    calls.push(argv);
    return { cmd: 'sh', args: ['-c', script], env: { PATH: process.env.PATH ?? '' } };
  };
}

const runChecks = (
  wt: string,
  changedPaths: string[],
  script: string,
  calls: string[][] = [],
  scope?: boolean,
) =>
  runHandoffChecks({
    suites: [],
    worktree: wt,
    changedPaths,
    headSha: 'abcdef1234567890',
    logDir: join(tmp('pack-log-'), 'checks'),
    launch: launcher(script, calls),
    ...(scope
      ? {
          scope: {
            mayEdit: (p: string) => !p.startsWith('apps/server/'),
            ownerOf: () => 'builder',
            defer: false,
            reportHint: 'Ask with `aom question --topic code`.',
          },
        }
      : {}),
  });

describe('the assistant pack handoff check', () => {
  it('applies only with the generator and a card diff that touches an input or the pack', () => {
    const wt = withGenerator();
    expect(assistantPackApplies(wt, [ARTICLE])).toBe(true);
    expect(assistantPackApplies(wt, [PACK])).toBe(true);
    expect(assistantPackApplies(wt, ['docs/assistant/product-facts.md'])).toBe(true);
    expect(assistantPackApplies(wt, ['apps/web/src/help/articles-other/x.md', 'README.md'])).toBe(false);
    expect(assistantPackApplies(tmp('no-gen-'), [ARTICLE])).toBe(false);
    expect(outsidePack([PACK, 'README.md'])).toEqual(['README.md']);
    expect(
      packDriftLines('x\nassistant-pack: stale a/b c.md\nassistant-pack: 1 file(s) out of date'),
    ).toEqual([{ kind: 'stale', file: 'a/b c.md' }]);
  });

  it('a stale pack is refused, naming the file and the command; a fresh pack passes', async () => {
    const wt = withGenerator();
    const calls: string[][] = [];
    const stale = await runChecks(wt, [ARTICLE], `echo "assistant-pack: stale ${PACK}"; exit 1`, calls);
    expect(calls[0]).toEqual([...ASSISTANT_PACK_CHECK_ARGV]);
    expect(stale.evidence).toHaveLength(1);
    expect(stale.evidence[0]).toMatchObject({
      name: 'assistant pack',
      status: 'failed',
      fix: ASSISTANT_PACK_COMMAND,
    });
    expect(stale.refusal).toContain(PACK);
    expect(stale.refusal).toContain(ASSISTANT_PACK_COMMAND);
    expect(stale.refusal).toContain('never edit the pack by hand');
    const fresh = await runChecks(wt, [ARTICLE], 'echo "assistant-pack: up to date"');
    expect(fresh.evidence[0]?.status).toBe('passed');
    expect(fresh.blocking).toEqual([]);
  });

  it('is skipped (never launched) when the diff touches neither articles nor the pack', async () => {
    const calls: string[][] = [];
    const r = await runChecks(withGenerator(), ['src/other.ts'], 'exit 1', calls);
    expect(r.evidence).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('a generator that cannot run is an environment error, never a stale pack', async () => {
    const wt = withGenerator();
    const crash = await runChecks(wt, [ARTICLE], 'echo "TypeError: boom" >&2; exit 1');
    expect(crash.evidence[0]?.status).toBe('error');
    expect(crash.evidence[0]?.summary).toContain('an environment problem, not a stale pack');
    const missing = await runChecks(wt, [ARTICLE], 'echo "sh: 1: tsx: not found"; exit 127');
    expect(missing.evidence[0]?.status).toBe('error');
    expect(missing.evidence[0]?.summary).toContain('not a stale pack');
  });

  it('a tester cannot edit the pack: the stale file is owed by the builder and still blocks', async () => {
    const r = await runChecks(
      withGenerator(),
      [PACK],
      `echo "assistant-pack: stale ${PACK}"; exit 1`,
      [],
      true,
    );
    expect(r.evidence[0]?.status).toBe('failed');
    expect(r.evidence[0]?.owed?.[0]).toContain(PACK);
    expect(r.refusal).toContain('Only a builder can fix');
  });

  it('runs with the project suites, first', async () => {
    const wt = withGenerator();
    const r = await runHandoffChecks({
      suites: [
        IntegrationSuiteSchema.parse({
          name: 'lint',
          repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
          kind: 'check',
          cmd: ['sh', '-c', 'exit 0'],
        }),
      ],
      worktree: wt,
      changedPaths: [ARTICLE],
      headSha: 'abcdef1234567890',
      logDir: join(tmp('pack-log-'), 'checks'),
      launch: launcher('echo "assistant-pack: up to date"'),
    });
    expect(r.evidence.map((e) => e.name)).toEqual(['assistant pack', 'lint']);
  });
});

describe('regenerateAssistantPack (the docs stage)', () => {
  function setup() {
    const repo = makeRepo();
    write(repo.clone, GENERATOR, '// generator\n');
    write(repo.clone, PACK, 'old\n');
    write(repo.clone, ARTICLE, 'article\n');
    sh(repo.clone, 'git', ['add', '-A']);
    sh(repo.clone, 'git', ['commit', '-m', 'start']);
    return repo.clone;
  }
  const input = (
    wt: string,
    changed: string[],
    script: string,
    calls: string[][] = [],
    commits: string[][] = [],
  ) => ({
    worktree: wt,
    changedPaths: changed,
    launch: launcher(script, calls),
    run: (l: CheckLaunch) => capture(l, wt, 10_000, undefined, nodeSpawn),
    commit: async (files: string[]) => {
      commits.push(files);
    },
  });

  it('commits exactly the changed pack files', async () => {
    const wt = setup();
    const commits: string[][] = [];
    const r = await regenerateAssistantPack(input(wt, [ARTICLE], `echo new > ${PACK}`, [], commits));
    expect(r).toEqual({ ran: true, ok: true, files: [PACK] });
    expect(commits).toEqual([[PACK]]);
  });

  it('does not commit when the pack does not change', async () => {
    const wt = setup();
    const commits: string[][] = [];
    const r = await regenerateAssistantPack(input(wt, [ARTICLE], 'true', [], commits));
    expect(r).toEqual({ ran: true, ok: true, files: [] });
    expect(commits).toEqual([]);
  });

  it('does not run the generator without a help-article or pack change', async () => {
    const wt = setup();
    const calls: string[][] = [];
    expect(await regenerateAssistantPack(input(wt, ['src/a.ts'], 'true', calls))).toEqual({ ran: false });
    expect(calls).toEqual([]);
  });

  it('refuses when the generator changes a file outside the pack', async () => {
    const wt = setup();
    const commits: string[][] = [];
    const r = await regenerateAssistantPack(
      input(wt, [ARTICLE], `echo x > ${PACK}; echo y > stray.txt`, [], commits),
    );
    expect(r).toMatchObject({ refused: expect.stringContaining('stray.txt') });
    expect(commits).toEqual([]);
  });

  it('a generator that fails is reported, not committed and not a refusal', async () => {
    const wt = setup();
    const commits: string[][] = [];
    const r = await regenerateAssistantPack(input(wt, [ARTICLE], 'echo boom; exit 1', [], commits));
    expect(r).toMatchObject({ ran: true, ok: false });
    expect(commits).toEqual([]);
  });
});
