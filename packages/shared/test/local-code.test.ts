import { describe, expect, it } from 'vitest';
import {
  CommandPayloadSchemas,
  CreateProjectRequestSchema,
  MoveRepoToHostRequestSchema,
  RepoCreateLocalPayloadSchema,
} from '../src/index.ts';

const WS = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';

describe('keep the code on this computer: contract', () => {
  it('accepts the local option with a computer', () => {
    const r = CreateProjectRequestSchema.safeParse({
      key: 'TOY',
      name: 'Toy',
      code: { kind: 'local', workstationId: WS },
    });
    expect(r.success).toBe(true);
  });

  it('refuses a remote URL, or any other key, next to the local option', () => {
    const r = CreateProjectRequestSchema.safeParse({
      key: 'TOY',
      name: 'Toy',
      code: { kind: 'local', workstationId: WS, remoteUrl: 'https://github.com/a/b.git' },
    });
    expect(r.success).toBe(false);
  });

  it('refuses a computer that is not an id', () => {
    expect(
      CreateProjectRequestSchema.safeParse({
        key: 'TOY',
        name: 'Toy',
        code: { kind: 'local', workstationId: 'x' },
      }).success,
    ).toBe(false);
  });

  it('is optional: a project without it is unchanged', () => {
    const r = CreateProjectRequestSchema.safeParse({ key: 'TOY', name: 'Toy' });
    expect(r.success && r.data.code).toBeUndefined();
  });

  it('move request refuses extra keys and defaults to private', () => {
    expect(MoveRepoToHostRequestSchema.safeParse({ provider: 'github', token: 'x' }).success).toBe(false);
    const ok = MoveRepoToHostRequestSchema.parse({ provider: 'github' });
    expect(ok.visibility).toBe('private');
  });

  it('both runner commands parse', () => {
    expect(
      CommandPayloadSchemas['repo.create_local'].safeParse({
        requestId: WS,
        name: 'toy',
        projectKey: 'TOY',
        projectName: 'Toy',
      }).success,
    ).toBe(true);
    expect(
      RepoCreateLocalPayloadSchema.safeParse({
        requestId: WS,
        name: 'toy',
        projectKey: 'T',
        projectName: 'T',
        url: 'x',
      }).success,
    ).toBe(false);
    expect(
      CommandPayloadSchemas['repo.move_to_host'].safeParse({
        requestId: WS,
        moveId: WS,
        remoteUrlNormalized: 'home/u/x',
        provider: 'github',
        name: 'toy',
        visibility: 'private',
      }).success,
    ).toBe(true);
  });
});
