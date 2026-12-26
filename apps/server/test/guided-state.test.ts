import { compileSetup, earlierScriptsOf, localAdoptEnv, sha256Hex, sshShipEnv } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { guidedState } from '../src/delivery/recipes.ts';

const BUILD = {
  target: 'runtime',
  args: [
    { name: 'RUNNER_RELEASE', value: 'own-key' },
    { name: 'AOM_RUNNER_RELEASE_PUBKEY', secret: 'UAT_RUNNER_PUBKEY' },
  ],
};

/** A test copy on this computer and a live server that builds here, with build settings. */
function setup() {
  const uat = localAdoptEnv({
    name: 'uat',
    label: 'Test copy',
    target: 'aom-uat',
    composeFile: '~/.config/aom-uat/docker-compose.yml',
    service: 'app',
    imageName: 'aom-uat-app',
    appUrl: 'http://localhost:4700',
  });
  const production = sshShipEnv(
    {
      name: 'production',
      label: 'Live site',
      target: 'prod-server',
      host: 'prod-server',
      composeFile: '/opt/app/docker-compose.yml',
      service: 'app',
      imageName: 'guildwise-hq',
      imageVar: 'GUILDWISE_IMAGE',
      healthUrl: 'https://hq.example.com/ready',
    },
    'uat',
  );
  const r = compileSetup({
    environments: [uat, { ...production, app: { ...production.app, build: BUILD } }],
  });
  if (!r.ok) throw new Error(r.issues.join('; '));
  return r;
}

/** The files on disk: what this generator writes, with `replace` swapping the text of some scripts. */
function onDisk(r: ReturnType<typeof setup>, replace: Record<string, string> = {}) {
  return r.files.map((f) => ({ path: f.path, sha256: sha256Hex(replace[f.path] ?? f.content) }));
}

const earlierProduction = (r: ReturnType<typeof setup>) => {
  const env = r.setup.environments.find((e) => e.name === 'production');
  if (!env) throw new Error('no production');
  const [script] = earlierScriptsOf(r.setup, env);
  if (!script) throw new Error('no earlier script');
  return script;
};

describe('guidedState: an earlier script of this generator is not a hand edit', () => {
  it('the current output is neither hand-edited nor older', () => {
    const r = setup();
    expect(guidedState(r.setup, onDisk(r))).toMatchObject({ handEdited: [], outdated: false });
  });

  it('the script an earlier release wrote for a server that builds here is older, not hand-edited', () => {
    const r = setup();
    const state = guidedState(r.setup, onDisk(r, { 'scripts/production.sh': earlierProduction(r) }));
    expect(state).toMatchObject({ handEdited: [], outdated: true });
  });

  it('the this-computer script from before companions is older, not hand-edited', () => {
    const r = setup();
    const env = r.setup.environments.find((e) => e.name === 'uat');
    if (!env) throw new Error('no uat');
    const [before] = earlierScriptsOf(r.setup, env);
    if (!before) throw new Error('no earlier script');
    expect(before).not.toBe(r.files.find((f) => f.path === 'scripts/uat.sh')?.content);
    const state = guidedState(r.setup, onDisk(r, { 'scripts/uat.sh': before }));
    expect(state).toMatchObject({ handEdited: [], outdated: true });
  });

  it('the this-computer script from before one-time jobs ran once per version is older, not hand-edited', () => {
    const r = setup();
    const env = r.setup.environments.find((e) => e.name === 'uat');
    if (!env) throw new Error('no uat');
    const onceEver = earlierScriptsOf(r.setup, env).at(-1);
    if (!onceEver) throw new Error('no earlier script');
    expect(onceEver).toContain('companion_ok');
    const state = guidedState(r.setup, onDisk(r, { 'scripts/uat.sh': onceEver }));
    expect(state).toMatchObject({ handEdited: [], outdated: true });
  });

  it('that earlier script with one line changed is still a hand edit', () => {
    const r = setup();
    const edited = earlierProduction(r).replace('BACKUP_FILE=""', 'BACKUP_FILE="/tmp/x"');
    const state = guidedState(r.setup, onDisk(r, { 'scripts/production.sh': edited }));
    expect(state).toMatchObject({ handEdited: ['production'], outdated: false });
  });

  it('a current script edited by hand is a hand edit; the older one next to it stays older', () => {
    const r = setup();
    const uat = r.files.find((f) => f.path === 'scripts/uat.sh')?.content ?? '';
    const state = guidedState(
      r.setup,
      onDisk(r, {
        'scripts/uat.sh': `${uat}\n# by hand\n`,
        'scripts/production.sh': earlierProduction(r),
      }),
    );
    expect(state).toMatchObject({ handEdited: ['uat'], outdated: true });
  });

  it('a reserved secret name does not stop the classification of what is on disk', () => {
    const r = setup();
    const withReserved = {
      ...r.setup,
      environments: r.setup.environments.map((e) =>
        e.name === 'uat' ? { ...e, secrets: ['DOCKER_HOST'] } : e,
      ),
    };
    expect(compileSetup(withReserved).ok).toBe(false);
    const uat = r.files.find((f) => f.path === 'scripts/uat.sh')?.content ?? '';
    const state = guidedState(withReserved, onDisk(r, { 'scripts/uat.sh': `${uat}\n# by hand\n` }));
    expect(state.handEdited).toEqual(['uat']);
  });
});
