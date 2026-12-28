import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNNER_COMMAND_HELP, RUNNER_COMMAND_PLACEHOLDER } from '@aom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectReleaseFormatter, formatReleaseFiles } from '../src/git/release-format.ts';
import { gateReleaseSign } from '../src/policy/gate.ts';
import { deployPinCommitAll, deployPinCommitTarget, pinCommitAllIsOn } from '../src/policy/grants.ts';
import { resetCliHint } from '../src/policy/local-command.ts';
import { DEFAULT_POLICY, type Policy, PolicySchema } from '../src/policy/schema.ts';

/**
 * Messages that tell a person to run a runner command show the command of this computer: the short command when in
 * place (here `guildwise-runner-uat`), else the placeholder with the help line, never a bare `guildwise-runner`.
 */
const SHORT = 'guildwise-runner-uat';
const set = (p: Partial<Policy>): Policy => PolicySchema.parse({ ...DEFAULT_POLICY, setupDone: true, ...p });
const TARGET = '0190a000-0000-7000-8000-000000000021';

afterEach(() => resetCliHint());

describe('runner command hints use the builder', () => {
  it('deploy pin-commit off: the message when every target is bound', () => {
    resetCliHint(SHORT);
    expect(pinCommitAllIsOn()).toContain(`\`${SHORT} deploy pin-commit off\``);
    expect(() => deployPinCommitTarget(deployPinCommitAll(set({}), true), TARGET, false)).toThrow(
      `${SHORT} deploy pin-commit off`,
    );
    resetCliHint(null);
    expect(pinCommitAllIsOn()).toContain(
      `${RUNNER_COMMAND_PLACEHOLDER} deploy pin-commit off (${RUNNER_COMMAND_HELP})`,
    );
    expect(pinCommitAllIsOn()).not.toMatch(/`guildwise-runner deploy/);
  });

  it('signing add-key: a release signed with a key this workstation does not hold', () => {
    resetCliHint(SHORT);
    const d = gateReleaseSign(set({}), {
      releaseId: '0190a000-0000-7000-8000-000000000020',
      targetId: TARGET,
      targetName: 'uat',
      projectName: 'Guildwise',
      version: '1.10.0',
      keyId: '8399E5B65A3876B0',
      artefact: 'release/uat/manifest.json',
      repoId: '0190a000-0000-7000-8000-000000000022',
      artefactSha256: 'a'.repeat(64),
    });
    expect(d).toMatchObject({ action: 'refuse' });
    expect(d.action === 'refuse' && d.reason).toContain(
      `(${SHORT} signing add-key --key-id 8399E5B65A3876B0 --key-file <path>)`,
    );
  });

  it('formatter pin: the fallback command when no step command is raised', async () => {
    resetCliHint(SHORT);
    const wt = mkdtempSync(join(tmpdir(), 'aom-hint-fmt-'));
    writeFileSync(join(wt, 'biome.json'), '{}');
    writeFileSync(join(wt, 'CHANGELOG.md'), '# x\n');
    writeFileSync(join(wt, 'package.json'), '{"devDependencies":{"@biomejs/biome":"2.0.0"}}');
    writeFileSync(join(wt, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    const pkg = join(wt, 'node_modules', '@biomejs', 'biome');
    mkdirSync(join(pkg, 'bin'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), '{"name":"@biomejs/biome","version":"2.0.0"}');
    writeFileSync(join(pkg, 'bin', 'biome'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    mkdirSync(join(wt, 'node_modules', '.bin'), { recursive: true });
    symlinkSync(join(pkg, 'bin', 'biome'), join(wt, 'node_modules', '.bin', 'biome'));
    expect(detectReleaseFormatter(wt)).toBeTruthy();
    const out = await formatReleaseFiles({
      worktree: wt,
      files: ['CHANGELOG.md'],
      repoPath: wt,
      pathDirs: [],
      exec: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false })),
      platform: 'linux',
      formatterPinned: () => false,
    });
    expect(out.state === 'skipped' && out.reason).toMatch(
      new RegExp(`\`${SHORT} formatter pin [0-9a-f]{64}\``),
    );
  });
});
