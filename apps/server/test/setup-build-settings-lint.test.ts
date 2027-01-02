import { compileSetup, type DeliverySetup, localAdoptEnv, type ProbeReport } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { buildSettingsLint } from '../src/delivery/setup.ts';

function setupWith(
  alsoRebuild?: Array<{ service: string; imageName: string }>,
  companions?: string[],
): DeliverySetup {
  const env = localAdoptEnv({
    name: 'uat',
    label: 'Test copy',
    target: 'aom-uat',
    composeFile: '~/srv/uat/docker-compose.yml',
    service: 'app',
    imageName: 'uat-app',
    appUrl: 'http://localhost:4700',
  }) as unknown as { app: Record<string, unknown> };
  if (alsoRebuild) env.app = { ...env.app, alsoRebuild };
  if (companions) {
    const e = env as unknown as { steps: Array<{ kind: string; companions?: string[] }> };
    e.steps = e.steps.map((x) => (x.kind === 'compose_up_local' ? { ...x, companions } : x));
  }
  const r = compileSetup({ environments: [env] });
  if (!r.ok) throw new Error(r.issues.join('; '));
  return r.setup;
}

const report = (services: string[]): ProbeReport =>
  ({
    composeFiles: [
      { path: '/home/me/srv/uat/docker-compose.yml', services: services.map((name) => ({ name })) },
    ],
  }) as unknown as ProbeReport;

describe('buildSettingsLint: the services to rebuild come from the compose file', () => {
  it('nothing to say for a setup without other parts', () => {
    expect(buildSettingsLint(setupWith(), { uat: report(['app']) })).toEqual([]);
  });

  it('a service the compose file has is fine', () => {
    const s = setupWith([{ service: 'video-worker', imageName: 'uat-video-worker' }]);
    expect(buildSettingsLint(s, { uat: report(['app', 'video-worker']) })).toEqual([]);
  });

  it('a service it does not have is an error (the save is refused)', () => {
    const s = setupWith([{ service: 'worker', imageName: 'uat-worker' }]);
    expect(buildSettingsLint(s, { uat: report(['app', 'video-worker']) })).toEqual([
      {
        level: 'error',
        code: 'unknown_service',
        env: 'uat',
        message: 'uat: the compose file has no service called worker',
      },
    ]);
  });

  it('without a report of the file it is a warning', () => {
    const s = setupWith([{ service: 'worker', imageName: 'uat-worker' }]);
    const out = buildSettingsLint(s, { uat: null });
    expect(out).toHaveLength(1);
    expect(out[0]?.level).toBe('warn');
  });

  it('companions must be in the compose file (a profiled one is fine when listed)', () => {
    const rep = report(['app', 'caddy', 'mailpit']);
    expect(buildSettingsLint(setupWith(undefined, ['caddy', 'mailpit']), { uat: rep })).toEqual([]);
    expect(buildSettingsLint(setupWith(undefined, ['proxy']), { uat: rep })).toEqual([
      {
        level: 'error',
        code: 'unknown_service',
        env: 'uat',
        message: 'uat: the compose file has no service called proxy',
      },
    ]);
  });
});
