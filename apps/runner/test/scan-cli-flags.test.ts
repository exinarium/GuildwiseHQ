import { DEVOPS_SCAN_COMMANDS, devopsScanOffered, SCAN_CLI_FLAGS, type ScanCliCommand } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type AomContext, parseArgs, runAom, USAGE } from '../src/aom/aom-cli.ts';
import { SCAN_AOM_SPECS } from '../src/devops/guard.ts';

// Every `aom` command the scan guard allows exists in the CLI, and every flag the guard allows for it is one the CLI
// reads for that command (SCAN_CLI_FLAGS, which the CLI handlers read their flag names from), parsed the same way.

const noIpc = (): { ctx: AomContext; err: string[] } => {
  const err: string[] = [];
  return {
    err,
    ctx: {
      env: {},
      io: { out: () => undefined, err: (s) => err.push(s) },
      fetch: (() => Promise.reject(new Error('no network'))) as typeof fetch,
      readFile: () => {
        throw new Error('no files');
      },
    },
  };
};

const declared = (path: readonly string[]) => SCAN_CLI_FLAGS[path.join(' ') as ScanCliCommand];

describe('the scan guard allows only what the CLI reads', () => {
  it('covers every shared scan command, repair included', () => {
    expect(SCAN_AOM_SPECS.map((s) => s.path.join(' ')).sort()).toEqual(
      DEVOPS_SCAN_COMMANDS.map((c) => c.command as string).sort(),
    );
  });

  for (const { path, spec } of SCAN_AOM_SPECS) {
    const name = path.join(' ');
    describe(`aom ${name}`, () => {
      it('is a command of the CLI', async () => {
        const { ctx, err } = noIpc();
        const code = await runAom([...path], ctx);
        expect(err.join('')).not.toContain('is not available in this version');
        expect(code).not.toBe(2);
        expect(USAGE).toContain(` ${name} `);
      });

      it('declares the flags the CLI reads for it', () => {
        expect(declared(path)).toBeDefined();
      });

      it('allows only switches the CLI reads, and the CLI parses them as switches', () => {
        const switches = Object.values(declared(path).switches) as string[];
        for (const f of spec.longs ?? []) {
          expect(switches, `--${f}`).toContain(f);
          expect(parseArgs([`--${f}`], path[0]).flags.get(f), `--${f}`).toEqual(['true']);
        }
      });

      it('allows only value flags the CLI reads, and the CLI parses them as values', () => {
        const values = Object.values(declared(path).values) as string[];
        for (const f of [...(spec.valueLongs ?? []), ...(spec.optionalValueLongs ?? [])]) {
          expect(values, `--${f}`).toContain(f);
          expect(parseArgs([`--${f}`, 'v'], path[0]).flags.get(f), `--${f}`).toEqual(['v']);
        }
      });

      it('allows no short flags (the CLI reads none)', () => {
        expect(spec.shorts ?? '').toBe('');
        expect(spec.valueShorts ?? '').toBe('');
      });
    });
  }

  it('devops-question: the guard allows exactly the declared flags', () => {
    const q = SCAN_AOM_SPECS.find((s) => s.path.join(' ') === 'devops-question');
    expect(q?.spec.valueLongs).toEqual(Object.values(SCAN_CLI_FLAGS['devops-question'].values));
    expect(q?.spec.valueLongs).toEqual(['text', 'reason']);
    expect(q?.spec.longs ?? []).toEqual([]);
  });

  it('devops-done: the guard no longer allows --message or --note (the CLI never read them)', () => {
    const d = SCAN_AOM_SPECS.find((s) => s.path.join(' ') === 'devops-done');
    expect(d?.spec.valueLongs).not.toContain('message');
    expect(d?.spec.valueLongs).not.toContain('note');
  });

  it('every flag an offered usage line names is allowed by the guard for that command', () => {
    for (const c of devopsScanOffered()) {
      const spec = SCAN_AOM_SPECS.find((s) => s.path.join(' ') === c.command)?.spec;
      const allowed = [...(spec?.longs ?? []), ...(spec?.valueLongs ?? [])];
      for (const m of c.usage.matchAll(/--([a-z][a-z-]*)/g))
        expect(allowed, `${c.command} --${m[1]}`).toContain(m[1]);
    }
  });
});
