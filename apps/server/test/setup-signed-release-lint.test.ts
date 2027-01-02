import { compileSetup, type DeliverySetup, localAdoptEnv } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { signedReleaseLint } from '../src/delivery/setup.ts';

function setupWith(copy: boolean): DeliverySetup {
  const env = localAdoptEnv({
    name: 'uat',
    label: 'Test copy',
    target: 'Guildwise-Cloud-UAT',
    composeFile: '~/srv/uat/docker-compose.yml',
    service: 'app',
    imageName: 'uat-app',
    appUrl: 'http://localhost:4700',
  }) as unknown as { steps: unknown[] };
  if (copy) env.steps = [{ kind: 'copy_runner_release' }, ...env.steps];
  const r = compileSetup({ environments: [env] });
  if (!r.ok) throw new Error(r.issues.join('; '));
  return r.setup;
}

const SIGNING = {
  keyId: '515674AC008F1CF3',
  publicKey: `RW${'A'.repeat(54)}`,
  artefact: 'release/manifest.json',
};

describe('signedReleaseLint: the copy of the signed runner release belongs to a place that takes only signed runners', () => {
  it('nothing to say when the place requires signing (the name compared case-insensitively)', () => {
    expect(
      signedReleaseLint(setupWith(true), [
        { name: 'guildwise-cloud-uat', signing: { ...SIGNING, required: true } },
      ]),
    ).toEqual([]);
  });

  it('nothing to say for a setup without the step', () => {
    expect(signedReleaseLint(setupWith(false), [{ name: 'other', signing: null }])).toEqual([]);
  });

  it.each([
    ['a place without signing', [{ name: 'Guildwise-Cloud-UAT', signing: null }]],
    [
      'a place where signing is not required',
      [{ name: 'Guildwise-Cloud-UAT', signing: { ...SIGNING, required: false } }],
    ],
    ['an unknown place', [{ name: 'elsewhere', signing: { ...SIGNING, required: true } }]],
  ])('an error for %s', (_label, targets) => {
    const out = signedReleaseLint(setupWith(true), targets);
    expect(out).toEqual([
      {
        level: 'error',
        code: 'signed_release_unavailable',
        env: 'uat',
        message:
          'uat: copying the signed release of the Guildwise app belongs to a place that takes only signed releases of the Guildwise app; Guildwise-Cloud-UAT does not. Under Places, press Guildwise app signing for it and choose Only deploy a signed Guildwise app, or remove the step.',
      },
    ]);
  });
});
