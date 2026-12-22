import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import config from '../tsup.config.ts';

/**
 * The runner bundle inlines src/aom/aom-cli.ts (the direct-model `aom` tool calls `runAom` in-process). There the module's
 * `import.meta.url` is the runner's own file, so its entry block must be switched off by the build, or the runner binary
 * starts as `aom` ("--version" is not available in this version).
 */
const dir = mkdtempSync(join(tmpdir(), 'aom-inlined-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const esbuild = createRequire(createRequire(import.meta.url).resolve('tsup'))('esbuild') as {
  build(o: Record<string, unknown>): Promise<unknown>;
};

async function bundleHost(name: string, define: Record<string, string>): Promise<string> {
  const entry = join(dir, `${name}.ts`);
  const cli = join(import.meta.dirname, '..', 'src', 'aom', 'aom-cli.ts');
  writeFileSync(
    entry,
    `import { runAom } from ${JSON.stringify(cli)};\nconsole.log('host ' + typeof runAom);\n`,
  );
  const outfile = join(dir, `${name}.mjs`);
  await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    define: { __AOM_RUNNER_RELEASE_PUBKEY__: '""', ...define },
    banner: {
      js: "import { createRequire as __aomCreateRequire } from 'node:module'; const require = __aomCreateRequire(import.meta.url);",
    },
    logLevel: 'error',
  });
  return outfile;
}

const run = (file: string) =>
  spawnSync(process.execPath, [file, '--version'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env },
  });

describe('aom-cli inlined into another bundle', () => {
  it('the runner build switches the aom entry block off; the aom build does not', () => {
    const builds = config as unknown as Array<{
      entry: Record<string, string>;
      define?: Record<string, string>;
    }>;
    const runner = builds.find((b) => 'aom-runner' in b.entry);
    const aom = builds.find((b) => 'aom' in b.entry);
    expect(runner?.define?.__AOM_CLI_ENTRY__).toBe('false');
    expect(aom?.define?.__AOM_CLI_ENTRY__).toBeUndefined();
  });

  it('with the runner define, the host runs its own code and not the aom dispatcher', async () => {
    const res = run(await bundleHost('host-off', { __AOM_CLI_ENTRY__: 'false' }));
    expect(res.stderr).not.toContain('is not available in this version');
    expect(res.stdout).toContain('host function');
    expect(res.status).toBe(0);
  }, 60_000);

  it('without it, the inlined entry block takes over (the bug the define prevents)', async () => {
    const res = run(await bundleHost('host-on', {}));
    expect(res.stderr).toContain('"--version" is not available in this version');
  }, 60_000);
});
