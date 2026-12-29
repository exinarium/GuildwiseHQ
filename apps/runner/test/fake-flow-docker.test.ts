import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * The fake docker the deploy scripts run against answers `docker inspect --format` the way the scripts read it: the release
 * script asks State.Running for every companion of the stack, the checks ask State.Status.
 */

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, 'fixtures', 'fake-flow-docker.sh');

function state(): string {
  const s = tmp('aom-fake-docker-');
  mkdirSync(join(s, 'c'), { recursive: true });
  writeFileSync(join(s, 'c', 'cache'), 'cid-1\nredis:7\nflow\n/srv/flow/docker-compose.yml\n\n');
  return s;
}

function inspect(s: string, format: string, id: string) {
  return spawnSync('bash', [FAKE, 'inspect', '--format', format, id], {
    env: { ...process.env, FAKE_STATE: s, FAKE_SIDE: '', FAKE_REAL_REGISTRY: '' },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('fake-flow-docker inspect', () => {
  it('answers State.Running with true while the container runs', () => {
    const r = inspect(state(), '{{.State.Running}}', 'cid-1');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('true');
  });

  it('answers State.Running with false when exited-<service> names part of its image', () => {
    const s = state();
    writeFileSync(join(s, 'exited-cache'), 'redis');
    const r = inspect(s, '{{.State.Running}}', 'cid-1');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('false');
  });

  it('keeps State.Running true when exited-<service> names another image', () => {
    const s = state();
    writeFileSync(join(s, 'exited-cache'), 'postgres');
    expect(inspect(s, '{{.State.Running}}', 'cid-1').stdout.trim()).toBe('true');
  });

  it('exits 1 for an unknown container id', () => {
    const r = inspect(state(), '{{.State.Running}}', 'cid-nope');
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
  });

  it('still answers State.Status as image|status|exit code|health', () => {
    const s = state();
    const fmt =
      '{{.Config.Image}}|{{.State.Status}}|{{.State.ExitCode}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}';
    expect(inspect(s, fmt, 'cid-1').stdout.trim()).toBe('redis:7|running|0|');
    writeFileSync(join(s, 'exited-cache'), 'redis');
    expect(inspect(s, fmt, 'cid-1').stdout.trim()).toBe('redis:7|exited|1|');
  });

  it('answers any other format with the image', () => {
    expect(inspect(state(), '{{.Config.Image}}', 'cid-1').stdout.trim()).toBe('redis:7');
  });
});
