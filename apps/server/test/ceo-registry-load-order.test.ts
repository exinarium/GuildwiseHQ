import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { ActionDef } from '../src/ceo/types.ts';

/**
 * The CEO action registry must be the same whichever server module loads first (an action file loaded first once built
 * it while its own list was still undefined, and with the shared worker graph every later test file saw a short list).
 * Each module is loaded first in its own process: a fresh module graph without resetting the shared one of the worker.
 */
const run = promisify(execFile);
const SERVER = new URL('..', import.meta.url);
const ACTION_FILES = readdirSync(new URL('src/ceo/', SERVER))
  .filter((f) => /^actions\d*\.ts$/.test(f))
  .sort();
const ALL_FINISHERS = ['changelog/write', 'guide/write', 'help/write', 'videos/author'];

type Loaded = { module: string; code: number; stderr: string; actions: string[]; finishers: string[] };

async function loadFirst(module: string): Promise<Loaded> {
  try {
    const { stdout, stderr } = await run(
      process.execPath,
      ['--import', 'tsx', 'test/fixtures/registry-load-order.ts', module],
      { cwd: SERVER, timeout: 90_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return { module, code: 0, stderr, ...JSON.parse(stdout) };
  } catch (e) {
    const err = e as { code?: number; stderr?: string; message: string };
    return { module, code: err.code ?? -1, stderr: err.stderr || err.message, actions: [], finishers: [] };
  }
}

/** Runs the loads, at most `limit` processes at a time, in the order given. */
async function loadAll(modules: string[], limit: number): Promise<Loaded[]> {
  const out: Loaded[] = new Array(modules.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < modules.length; i = next++) out[i] = await loadFirst(modules[i] as string);
  };
  await Promise.all(Array.from({ length: Math.min(limit, modules.length) }, worker));
  return out;
}

describe('CEO action registry load order', () => {
  it('has every action, in the same order, whichever action file or docs-prep-tasks.ts loads first', async () => {
    const modules = ['app.ts', ...ACTION_FILES.map((f) => `ceo/${f}`), 'release/docs-prep-tasks.ts'];
    const loaded = await loadAll(modules, 4);
    for (const l of loaded) expect(l.code, `${l.module} first:\n${l.stderr}`).toBe(0);
    const reference = loaded[0]?.actions;
    expect(reference).toEqual(
      expect.arrayContaining(['answer', 'triage', 'release', 'move', 'raise-model', 'send-to-tester']),
    );
    for (const l of loaded.slice(1)) expect(l.actions, `${l.module} first`).toEqual(reference);
    for (const l of loaded.filter((x) => x.module === 'app.ts' || x.module === 'release/docs-prep-tasks.ts'))
      expect(l.finishers, `${l.module} first`).toEqual(ALL_FINISHERS);
  }, 180_000);

  it('joins every actions*.ts file of the directory', () => {
    const registry = readFileSync(new URL('src/ceo/registry.ts', SERVER), 'utf8');
    expect(ACTION_FILES.length).toBeGreaterThan(1);
    for (const f of ACTION_FILES) {
      expect(registry, f).toContain(`from './${f}'`);
      expect(registry, f).toContain(`'${f}': `);
    }
  });
});

describe('joinActionLists', () => {
  const def = (name: string) => ({ name }) as unknown as ActionDef;

  it('throws naming the list that is not loaded, never a shorter registry', async () => {
    const { joinActionLists } = await import('../src/ceo/registry.ts');
    expect(() => joinActionLists({ 'actions.ts': { answer: def('a') }, 'actions6.ts': undefined })).toThrow(
      /actions6\.ts/,
    );
  });

  it('keeps the first order of the names and lets a later list win', async () => {
    const { joinActionLists } = await import('../src/ceo/registry.ts');
    const d2 = def('d2');
    const joined = joinActionLists({
      'a.ts': { answer: def('d1') },
      'b.ts': { answer: d2, move: def('d3') },
    });
    expect(Object.keys(joined)).toEqual(['answer', 'move']);
    expect(joined.answer).toBe(d2);
  });
});
