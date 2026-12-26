import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AwsCredentialError,
  type AwsKeys,
  awsAssumeRoleSource,
  awsCliEnv,
  awsProfileSource,
  bedrockCredentialSource,
  cachedAwsSource,
  findAwsCli,
  parseProcessCredentials,
  type RunCli,
  roleSessionName,
} from '../src/direct/aws-credentials.ts';
import { type BackendConfig, ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { redactSecrets } from '../src/secrets/redact.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { sealOrg, sealWs } from './seal-helpers.ts';

cleanupTmp();

/**
 * GWP-561: the AWS credential sources of the Bedrock route: the lazy cache (renewed before expiry, one fetch in flight, a
 * failure not cached), the AWS CLI profile source (exact argv, minimal env, one fixed message per failure), and the STS
 * AssumeRole source (signed, parsed, one fixed message per refusal). No message ever holds a key.
 */

const SECRET = 'FAKE-SECRET-d41e9a';
const TOKEN = 'FAKE-SESSION-77c2b0';
const T0 = Date.parse('2026-12-23T10:00:00Z');

const cliJson = (id: string, exp?: string) =>
  JSON.stringify({
    Version: 1,
    AccessKeyId: id,
    SecretAccessKey: `${SECRET}-${id}`,
    SessionToken: `${TOKEN}-${id}`,
    ...(exp ? { Expiration: exp } : {}),
  });

function fakeCli(answers: Array<Partial<Awaited<ReturnType<RunCli>>>>) {
  const calls: Array<{ file: string; args: string[]; env: Record<string, string>; timeoutMs: number }> = [];
  const run: RunCli = async (file, args, o) => {
    calls.push({ file, args, env: o.env, timeoutMs: o.timeoutMs });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)] ?? {};
    return { exitCode: 0, stdout: '', stderr: '', ...a };
  };
  return { run, calls };
}

describe('the credential cache', () => {
  it('keeps keys until 5 minutes before they expire, then fetches again', async () => {
    let t = T0;
    let n = 0;
    const src = cachedAwsSource(
      'test',
      async () => ({ keys: { accessKeyId: `K${++n}`, secretAccessKey: 's' }, expiresAt: T0 + 60 * 60_000 }),
      { now: () => t },
    );
    expect((await src.credentials()).accessKeyId).toBe('K1');
    t = T0 + 54 * 60_000;
    expect((await src.credentials()).accessKeyId).toBe('K1');
    t = T0 + 55 * 60_000;
    expect((await src.credentials()).accessKeyId).toBe('K2');
  });

  it('keeps keys without an expiry for 15 minutes; keys already near expiry for at most a minute', async () => {
    let t = T0;
    let n = 0;
    let exp: number | undefined;
    const src = cachedAwsSource(
      'test',
      async () => ({
        keys: { accessKeyId: `K${++n}`, secretAccessKey: 's' },
        ...(exp ? { expiresAt: exp } : {}),
      }),
      { now: () => t },
    );
    await src.credentials();
    t += 14 * 60_000;
    expect((await src.credentials()).accessKeyId).toBe('K1');
    t += 60_000;
    exp = t + 2 * 60_000; // within the margin already
    expect((await src.credentials()).accessKeyId).toBe('K2');
    t += 59_000;
    expect((await src.credentials()).accessKeyId).toBe('K2');
    t += 1_000;
    expect((await src.credentials()).accessKeyId).toBe('K3');
  });

  it('shares one fetch between concurrent callers, does not cache a failure, and forgets on invalidate', async () => {
    let n = 0;
    let fail = false;
    const src = cachedAwsSource('test', async () => {
      n++;
      await new Promise((r) => setTimeout(r, 5));
      if (fail) throw new AwsCredentialError('no');
      return { keys: { accessKeyId: `K${n}`, secretAccessKey: 's' } };
    });
    const all = await Promise.all([src.credentials(), src.credentials(), src.credentials()]);
    expect(n).toBe(1);
    expect(all.map((k) => k.accessKeyId)).toEqual(['K1', 'K1', 'K1']);
    src.invalidate();
    fail = true;
    await expect(src.credentials()).rejects.toThrow('no');
    fail = false;
    expect((await src.credentials()).accessKeyId).toBe('K3');
    expect(n).toBe(3);
  });

  it('registers each new key set for redaction and unregisters the one it replaces', async () => {
    let n = 0;
    const seen: Array<[AwsKeys, AwsKeys | undefined]> = [];
    const src = cachedAwsSource(
      'test',
      async () => ({ keys: { accessKeyId: `K${++n}`, secretAccessKey: `S${n}` } }),
      { onKeys: (k, old) => seen.push([k, old]) },
    );
    await src.credentials();
    src.invalidate();
    await src.credentials();
    expect(seen.map(([k, o]) => [k.accessKeyId, o?.accessKeyId])).toEqual([
      ['K1', undefined],
      ['K2', 'K1'],
    ]);
  });
});

describe('the AWS profile source (AWS CLI export-credentials)', () => {
  it('runs exactly `configure export-credentials --profile dev --format process` with a minimal env', async () => {
    const cli = fakeCli([{ stdout: cliJson('ASIAPROFILE1', '2026-12-23T11:00:00Z') }]);
    const src = awsProfileSource('dev', cli.run, { cli: '/usr/bin/aws' });
    const k = await src.credentials();
    expect(k).toEqual({
      accessKeyId: 'ASIAPROFILE1',
      secretAccessKey: `${SECRET}-ASIAPROFILE1`,
      sessionToken: `${TOKEN}-ASIAPROFILE1`,
    });
    expect(cli.calls).toHaveLength(1);
    expect(cli.calls[0]?.file).toBe('/usr/bin/aws');
    expect(cli.calls[0]?.args).toEqual([
      'configure',
      'export-credentials',
      '--profile',
      'dev',
      '--format',
      'process',
    ]);
    expect(cli.calls[0]?.timeoutMs).toBe(30_000);
    // the new keys are redacted from logs
    expect(redactSecrets(`x ${SECRET}-ASIAPROFILE1 y`)).not.toContain(SECRET);
  });

  it('the CLI env never carries a key or AWS_PROFILE; only what finds the config', () => {
    const env = awsCliEnv({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      AWS_ACCESS_KEY_ID: 'AKIA',
      AWS_SECRET_ACCESS_KEY: 'x',
      AWS_SESSION_TOKEN: 'y',
      AWS_PROFILE: 'other',
      AWS_CONFIG_FILE: '/c',
      AWS_SHARED_CREDENTIALS_FILE: '/s',
      AWS_SSO_SESSION: 'z',
      GITHUB_TOKEN: 'ghp',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/runner',
      LANG: 'C.UTF-8',
      AWS_PAGER: '',
      AWS_CLI_AUTO_PROMPT: 'off',
      AWS_CONFIG_FILE: '/c',
      AWS_SHARED_CREDENTIALS_FILE: '/s',
      AWS_SSO_SESSION: 'z',
    });
  });

  it('finds aws on PATH, then in the usual install places', () => {
    expect(findAwsCli('/a:/b', (p) => p === '/b/aws')).toBe('/b/aws');
    expect(findAwsCli('/a', (p) => p === '/opt/homebrew/bin/aws')).toBe('/opt/homebrew/bin/aws');
    expect(findAwsCli('/a', () => false)).toBe('aws');
  });

  it('refuses a profile name that would read as an option', () => {
    expect(() => awsProfileSource('-x', fakeCli([]).run)).toThrow(AwsCredentialError);
  });

  const failing: Array<[string, Partial<Awaited<ReturnType<RunCli>>>, RegExp]> = [
    [
      'aws not installed',
      { notFound: true, exitCode: -1 },
      /AWS CLI v2 is not installed.*install it \(2\.9 or later\)/,
    ],
    [
      'CLI older than 2.9',
      { exitCode: 252, stderr: 'aws: error: argument operation: Invalid choice, valid choices are: ...' },
      /older than 2\.9.*update it/,
    ],
    [
      'missing profile',
      { exitCode: 255, stderr: 'The config profile (dev) could not be found' },
      /not in the runner user's AWS config.*aws configure sso --profile dev/,
    ],
    [
      'expired SSO',
      {
        exitCode: 255,
        stderr: 'Error when retrieving token from sso: Token has expired and refresh failed',
      },
      /SSO login has expired: run `aws sso login --profile dev`/,
    ],
    [
      'denied role',
      {
        exitCode: 254,
        stderr: 'An error occurred (AccessDenied) when calling the AssumeRole operation: not authorized',
      },
      /refused to let the profile assume its role: check the role's trust policy/,
    ],
    [
      'no credentials',
      {
        exitCode: 253,
        stderr: 'Unable to locate credentials. You can configure credentials by running "aws configure".',
      },
      /gives no credentials: check it with `aws sts get-caller-identity --profile dev`/,
    ],
    ['timeout', { exitCode: -1, timedOut: true }, /did not answer within 30 seconds/],
    ['bad JSON', { stdout: `not json ${SECRET}` }, /returned no usable credentials/],
    [
      'missing fields',
      { stdout: JSON.stringify({ Version: 1, AccessKeyId: 'A' }) },
      /returned no usable credentials/,
    ],
    [
      'other exit',
      { exitCode: 3, stderr: `\nsomething odd happened ${'x'.repeat(300)}\nsecond line` },
      /could not get credentials \(exit 3\): something odd happened x+$/,
    ],
  ];
  for (const [name, answer, msg] of failing)
    it(`names the fix when the profile fails: ${name}`, async () => {
      const src = awsProfileSource('dev', fakeCli([answer]).run, { cli: 'aws' });
      expect(src.label).toBe("AWS profile 'dev'");
      const err = await src.credentials().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AwsCredentialError);
      const m = (err as Error).message;
      expect(m).toMatch(msg);
      expect(m).not.toContain(SECRET);
      expect(m.length).toBeLessThan(300);
    });

  it('the stderr line quoted for an unknown failure is redacted', async () => {
    const src = awsProfileSource(
      'dev',
      fakeCli([{ stdout: cliJson('ASIAREDACT', '2026-12-23T11:00:00Z') }]).run,
    );
    await src.credentials();
    const bad = awsProfileSource('dev', fakeCli([{ exitCode: 9, stderr: `oops ${SECRET}-ASIAREDACT` }]).run);
    await expect(bad.credentials()).rejects.toThrow(/exit 9/);
    await expect(bad.credentials()).rejects.not.toThrow(SECRET);
  });

  it('parses the credential_process JSON strictly', () => {
    expect(parseProcessCredentials(cliJson('A', '2026-12-23T11:00:00Z'))?.expiresAt).toBe(
      Date.parse('2026-12-23T11:00:00Z'),
    );
    expect(
      parseProcessCredentials(JSON.stringify({ Version: 1, AccessKeyId: 'A', SecretAccessKey: 'S' })),
    ).toEqual({
      keys: { accessKeyId: 'A', secretAccessKey: 'S' },
    });
    expect(
      parseProcessCredentials(JSON.stringify({ Version: 2, AccessKeyId: 'A', SecretAccessKey: 'S' })),
    ).toBeNull();
    expect(parseProcessCredentials(cliJson('A', 'not a date'))).toBeNull();
    expect(parseProcessCredentials('[]')).toBeNull();
  });
});

const STS_OK = (
  id: string,
  exp: string,
) => `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleResult>
    <AssumedRoleUser><Arn>arn:aws:sts::123456789012:assumed-role/bedrock/x</Arn><AssumedRoleId>AROA:x</AssumedRoleId></AssumedRoleUser>
    <Credentials>
      <AccessKeyId>${id}</AccessKeyId>
      <SecretAccessKey>${SECRET}-${id}</SecretAccessKey>
      <SessionToken>${TOKEN}-${id}</SessionToken>
      <Expiration>${exp}</Expiration>
    </Credentials>
  </AssumeRoleResult>
</AssumeRoleResponse>`;
const STS_ERR = (code: string) =>
  `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>m</Message></Error></ErrorResponse>`;

function fakeSts(answers: Array<{ status: number; body: string } | 'down'>) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body) });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (!a || a === 'down') throw new Error('ECONNREFUSED');
    return new Response(a.body, { status: a.status });
  };
  return { fetch, calls };
}

const BASE: AwsKeys = { accessKeyId: 'AKIABASE', secretAccessKey: 'base-secret' };
const ROLE = 'arn:aws:iam::123456789012:role/bedrock';

describe('the role source (STS AssumeRole, signed by the runner)', () => {
  it('sends a SigV4-signed AssumeRole with the role, a session name and the external id', async () => {
    const sts = fakeSts([{ status: 200, body: STS_OK('ASIAROLE1', '2026-12-23T11:00:00Z') }]);
    const src = awsAssumeRoleSource(BASE, ROLE, 'eu-west-1', sts.fetch, {
      externalId: 'ext-1',
      sessionRef: 'GWP-561/x',
      clock: () => new Date(T0),
    });
    expect(src.label).toBe(`IAM role ${ROLE}`);
    expect(await src.credentials()).toEqual({
      accessKeyId: 'ASIAROLE1',
      secretAccessKey: `${SECRET}-ASIAROLE1`,
      sessionToken: `${TOKEN}-ASIAROLE1`,
    });
    const c = sts.calls[0];
    expect(c?.url).toBe('https://sts.eu-west-1.amazonaws.com/');
    const body = new URLSearchParams(c?.body);
    expect(Object.fromEntries(body)).toEqual({
      Action: 'AssumeRole',
      Version: '2011-06-15',
      RoleArn: ROLE,
      RoleSessionName: 'aom-runner-GWP-561-x',
      DurationSeconds: '3600',
      ExternalId: 'ext-1',
    });
    expect(c?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIABASE\/20261223\/eu-west-1\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, /,
    );
    expect(c?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(c?.headers.host).toBeUndefined();
  });

  it('only a test may point it elsewhere than AWS STS', async () => {
    const sts = fakeSts([{ status: 200, body: STS_OK('A', '2026-12-23T11:00:00Z') }]);
    await awsAssumeRoleSource(BASE, ROLE, 'us-east-1', sts.fetch, {
      stsUrl: 'http://127.0.0.1:1/',
    }).credentials();
    await awsAssumeRoleSource(BASE, ROLE, 'us-east-1', sts.fetch, {
      stsUrl: 'http://127.0.0.1:1/',
      allowStsUrl: true,
    }).credentials();
    expect(sts.calls.map((c) => c.url)).toEqual([
      'https://sts.us-east-1.amazonaws.com/',
      'http://127.0.0.1:1/',
    ]);
  });

  it('cuts the session name to what STS accepts', () => {
    expect(roleSessionName('a b/c')).toBe('aom-runner-a-b-c');
    expect(roleSessionName(undefined)).toBe('aom-runner-session');
    expect(roleSessionName('x'.repeat(100))).toHaveLength(64);
  });

  const refusals: Array<[string, { status: number; body: string } | 'down', RegExp]> = [
    [
      'denied role',
      { status: 403, body: STS_ERR('AccessDenied') },
      /refused AssumeRole: check the role's trust policy \(and external id\)/,
    ],
    [
      'bad key',
      { status: 403, body: STS_ERR('InvalidClientTokenId') },
      /refused the stored access key: enter a valid key/,
    ],
    [
      'bad signature',
      { status: 403, body: STS_ERR('SignatureDoesNotMatch') },
      /refused the stored access key/,
    ],
    [
      'expired base token',
      { status: 400, body: STS_ERR('ExpiredToken') },
      /session token of the base key has expired/,
    ],
    ['unreachable', 'down', /could not be reached/],
    ['other', { status: 500, body: 'oops' }, /refused the request \(status 500\)/],
    ['unparsable success', { status: 200, body: '<x/>' }, /refused the request \(status 200\)/],
  ];
  for (const [name, answer, msg] of refusals)
    it(`names the fix when the role fails: ${name}`, async () => {
      const src = awsAssumeRoleSource(BASE, ROLE, 'us-east-1', fakeSts([answer]).fetch);
      const err = await src.credentials().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AwsCredentialError);
      expect((err as Error).message).toMatch(msg);
      expect((err as Error).message).not.toContain('base-secret');
    });
});

describe('the source of a stored Bedrock credential', () => {
  const cfg = (fields: Record<string, string>) =>
    ({ id: 'bedrock', source: 'workstation', fields, models: [] }) as unknown as BackendConfig;

  it('stored keys keep today’s path (no source); a profile or a role gets one', async () => {
    expect(bedrockCredentialSource(cfg({ region: 'us-east-1', bearerToken: 'k' }))).toBeNull();
    expect(
      bedrockCredentialSource(
        cfg({ region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' }),
      ),
    ).toBeNull();
    const cli = fakeCli([{ stdout: cliJson('ASIAP', '2026-12-23T11:00:00Z') }]);
    const p = bedrockCredentialSource(cfg({ region: 'us-east-1', awsProfile: 'dev' }), {
      run: cli.run,
      cli: 'aws',
    });
    expect(p?.label).toBe("AWS profile 'dev'");
    expect((await p?.credentials())?.accessKeyId).toBe('ASIAP');
    const sts = fakeSts([{ status: 200, body: STS_OK('ASIAR', '2026-12-23T11:00:00Z') }]);
    const r = bedrockCredentialSource(
      cfg({
        region: 'us-east-1',
        accessKeyId: 'AKIABASE',
        secretAccessKey: 'base-secret',
        roleArn: ROLE,
        externalId: 'e1',
      }),
      { fetch: sts.fetch, sessionRef: 'S1' },
    );
    expect(r?.label).toBe(`IAM role ${ROLE}`);
    expect((await r?.credentials())?.accessKeyId).toBe('ASIAR');
    expect(new URLSearchParams(sts.calls[0]?.body).get('ExternalId')).toBe('e1');
    expect(new URLSearchParams(sts.calls[0]?.body).get('RoleSessionName')).toBe('aom-runner-S1');
  });

  it('a role without the base key pair cannot be built', () => {
    expect(() => bedrockCredentialSource(cfg({ region: 'us-east-1', roleArn: ROLE }))).toThrow(
      /assuming a role needs an AWS access key/,
    );
  });
});

describe('storing a Bedrock credential with a profile (GWP-561)', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const profile = JSON.stringify({ region: 'us-east-1', awsProfile: 'dev' });

  it("a workstation's own credential may name a profile; an organization's may not", async () => {
    const paths = runnerPaths(join(tmp(), 'data'));
    const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
    const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
    const own = store.set({
      provider: 'bedrock',
      keyId: keys.publicKey.keyId,
      generation: 1,
      ciphertext: await sealWs(keys, 'bedrock', profile, undefined, 1),
      models: [],
    });
    expect(own).toMatchObject({ stored: true });
    expect(store.getBackend('bedrock')?.fields.awsProfile).toBe('dev');
    const org = store.set({
      provider: 'bedrock',
      source: 'org',
      orgId: ORG,
      generation: 1,
      keyId: keys.publicKey.keyId,
      ciphertext: await sealOrg(keys, ORG, 'bedrock', profile, 1),
      models: [],
    });
    expect(org).toMatchObject({ stored: false });
    expect((org as { error?: string }).error).toMatch(
      /organization's Bedrock credential cannot use an AWS profile/,
    );
    const role = store.set({
      provider: 'bedrock',
      source: 'org',
      orgId: ORG,
      generation: 2,
      keyId: keys.publicKey.keyId,
      ciphertext: await sealOrg(
        keys,
        ORG,
        'bedrock',
        JSON.stringify({ region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 's', roleArn: ROLE }),
        2,
      ),
      models: [],
    });
    expect(role).toMatchObject({ stored: true });
  });
});
