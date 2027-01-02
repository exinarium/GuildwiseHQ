import { describe, expect, it } from 'vitest';
import { draftProblem, emptyDraft } from '../components/providers/CredentialFields.tsx';

/** GWP-561: the credential form's check of a Bedrock AWS profile. */
describe('a Bedrock credential naming an AWS profile', () => {
  const draft = (fields: Record<string, string>) => ({ ...emptyDraft(), fields });

  it("is accepted for the workstation and refused for an organization's credential", () => {
    const d = draft({ region: 'us-east-1', awsProfile: 'dev' });
    expect(draftProblem('bedrock', d)).toBeNull();
    expect(draftProblem('bedrock', d, { orgSourced: true })).toMatch(
      /organization's Bedrock credential cannot use an AWS profile/,
    );
  });

  it("an organization's role or keys and its gateway URL are checked as before", () => {
    expect(
      draftProblem(
        'bedrock',
        draft({
          region: 'us-east-1',
          accessKeyId: 'A',
          secretAccessKey: 'S',
          roleArn: 'arn:aws:iam::123456789012:role/b',
        }),
        { orgSourced: true },
      ),
    ).toBeNull();
    expect(
      draftProblem(
        'gateway',
        { ...draft({ baseUrl: 'http://localhost:8080' }), models: 'm' },
        { orgSourced: true },
      ),
    ).toBeNull();
  });
});
