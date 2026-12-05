import { describe, expect, it } from 'vitest';
import { HelloSchema, RunnerReleaseManifestSchema } from '../src/index.ts';

describe('hello.build', () => {
  const build = HelloSchema.shape.build;
  it('accepts the build sha8 with or without the stamp, and is optional', () => {
    expect(build.parse({ sha8: 'a1b2c3d4', stamp: 1_700_000_000_000 })).toEqual({
      sha8: 'a1b2c3d4',
      stamp: 1_700_000_000_000,
    });
    expect(build.parse({ sha8: 'a1b2c3d4' })).toEqual({ sha8: 'a1b2c3d4' });
    expect(build.parse(undefined)).toBeUndefined();
  });

  it('drops a malformed build instead of failing the hello', () => {
    expect(build.parse({ sha8: 'nothex!!' })).toBeUndefined();
    expect(build.parse('a1b2c3d4')).toBeUndefined();
    expect(build.parse({ sha8: 'a1b2c3d4', stamp: -5 })).toBeUndefined();
  });
});

describe('release manifest build stamp', () => {
  it('is optional', () => {
    const m = {
      version: '1.10.2',
      file: 'aom-runner-1.10.2.tgz',
      sha256: 'a'.repeat(64),
      minRunner: '1.10.0',
      floor: '1.10.0',
      allowDowngrade: false,
    };
    expect(RunnerReleaseManifestSchema.parse(m).buildStamp).toBeUndefined();
    expect(RunnerReleaseManifestSchema.parse({ ...m, buildStamp: 5 }).buildStamp).toBe(5);
  });
});
