import { describe, expect, it } from 'vitest';
import { backendDef, bedrockSourceOf, validateBackendFields } from '../src/models/backends.ts';

/** GWP-561: a Bedrock credential's key source (stored keys, an AWS profile of the workstation, a role to assume). */

const R = { region: 'us-east-1' };
const PAIR = { accessKeyId: 'AKIA', secretAccessKey: 's' };
const ROLE = 'arn:aws:iam::123456789012:role/bedrock';

describe('the Bedrock key source', () => {
  it('is inferred from the fields', () => {
    expect(bedrockSourceOf({ ...R, ...PAIR })).toEqual({ kind: 'keys' });
    expect(bedrockSourceOf({ ...R, bearerToken: 'k' })).toEqual({ kind: 'keys' });
    expect(bedrockSourceOf({ ...R, awsProfile: ' dev ' })).toEqual({ kind: 'profile', profile: 'dev' });
    expect(bedrockSourceOf({ ...R, ...PAIR, roleArn: ROLE })).toEqual({ kind: 'role', roleArn: ROLE });
    expect(bedrockSourceOf({ ...R, ...PAIR, roleArn: ROLE, externalId: 'e-1' })).toEqual({
      kind: 'role',
      roleArn: ROLE,
      externalId: 'e-1',
    });
  });

  it('the form shows the three new optional, non-secret fields', () => {
    const f = backendDef('bedrock')?.fields.filter((x) =>
      ['awsProfile', 'roleArn', 'externalId'].includes(x.key),
    );
    expect(f?.map((x) => [x.key, x.secret, x.optional])).toEqual([
      ['awsProfile', false, true],
      ['roleArn', false, true],
      ['externalId', false, true],
    ]);
  });
});

describe('validating a Bedrock credential with a source', () => {
  it('accepts a workstation profile alone, and refuses it for an organization', () => {
    expect(validateBackendFields('bedrock', { ...R, awsProfile: 'dev-sso_1.x@y+z' })).toBeNull();
    expect(validateBackendFields('bedrock', { ...R, awsProfile: 'dev' }, { orgSourced: true })).toMatch(
      /organization's Bedrock credential cannot use an AWS profile/,
    );
  });

  it('refuses a profile name that could read as an option or is malformed', () => {
    expect(validateBackendFields('bedrock', { ...R, awsProfile: '-x' })).toMatch(/profile name looks wrong/);
    expect(validateBackendFields('bedrock', { ...R, awsProfile: 'a b' })).toMatch(/profile name looks wrong/);
    expect(validateBackendFields('bedrock', { ...R, awsProfile: 'x'.repeat(65) })).toMatch(
      /profile name looks wrong/,
    );
  });

  it('a profile replaces the keys and the role', () => {
    for (const extra of <Array<Record<string, string>>>[
      { bearerToken: 'k' },
      PAIR,
      { accessKeyId: 'a' },
      { sessionToken: 't' },
      { roleArn: ROLE },
    ])
      expect(validateBackendFields('bedrock', { ...R, awsProfile: 'dev', ...extra })).toBe(
        'an AWS profile replaces the keys and the role: leave them empty',
      );
  });

  it('a role needs the key pair and no API key; ARN and external id are checked', () => {
    expect(validateBackendFields('bedrock', { ...R, ...PAIR, roleArn: ROLE })).toBeNull();
    expect(
      validateBackendFields('bedrock', { ...R, ...PAIR, roleArn: ROLE }, { orgSourced: true }),
    ).toBeNull();
    expect(
      validateBackendFields('bedrock', {
        ...R,
        ...PAIR,
        roleArn: 'arn:aws-us-gov:iam::123456789012:role/a/b',
      }),
    ).toBeNull();
    expect(validateBackendFields('bedrock', { ...R, roleArn: ROLE })).toBe(
      'assuming a role needs an AWS access key',
    );
    expect(validateBackendFields('bedrock', { ...R, bearerToken: 'k', roleArn: ROLE })).toBe(
      'a Bedrock API key cannot assume a role',
    );
    expect(validateBackendFields('bedrock', { ...R, ...PAIR, roleArn: 'arn:aws:iam::123:role/x' })).toMatch(
      /IAM role looks wrong/,
    );
    expect(validateBackendFields('bedrock', { ...R, ...PAIR, roleArn: ROLE, externalId: 'x' })).toMatch(
      /external id looks wrong/,
    );
    expect(
      validateBackendFields('bedrock', { ...R, ...PAIR, roleArn: ROLE, externalId: 'ok-id_1' }),
    ).toBeNull();
    expect(validateBackendFields('bedrock', { ...R, ...PAIR, externalId: 'ok-id' })).toMatch(
      /only used with a role/,
    );
  });

  it('stored keys are checked as before; the empty case names the profile too', () => {
    expect(validateBackendFields('bedrock', { ...R, bearerToken: 'k' })).toBeNull();
    expect(validateBackendFields('bedrock', { ...R, ...PAIR, sessionToken: 't' })).toBeNull();
    expect(validateBackendFields('bedrock', { ...R, bearerToken: 'k', ...PAIR })).toMatch(/not both/);
    expect(validateBackendFields('bedrock', R)).toBe(
      'enter a Bedrock API key, an AWS access key, or an AWS profile of this workstation',
    );
  });
});
