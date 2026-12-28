import { RUNNER_COMMAND_HELP, type RunnerCliInfo, runnerCommandText } from '@aom/shared';

/** What a workstation reported about its runner command (`WorkstationDto.localAuthority`). */
type RunnerCliSource = { localAuthority?: RunnerCliInfo | null | undefined } | null | undefined;

/**
 * The runner command of that workstation as plain text: its short command (`guildwise-runner-uat passkey trust`), else
 * the full form it reported, else `<runner command> passkey trust` (never a bare program name that would not work).
 */
export function runnerCommandString(w: RunnerCliSource, sub: string): string {
  return runnerCommandText(w?.localAuthority, sub).text;
}

/** A runner command where no workstation is at hand (not paired yet, project-level panels): the placeholder form. */
export const anyRunnerCommand = (sub: string): string => runnerCommandText(null, sub).text;

/**
 * A runner command inline in a sentence, for one workstation. When the command of that workstation is not known (not
 * paired yet, an older runner), the placeholder shows with a note on how to find it.
 */
export function RunnerCommand({
  w,
  sub,
  testId = 'runner-command',
}: {
  w: RunnerCliSource;
  sub: string;
  testId?: string;
}) {
  const { text, known } = runnerCommandText(w?.localAuthority, sub);
  return (
    <>
      <code className="font-mono text-xs" data-testid={testId} data-known={known ? 'true' : 'false'}>
        {text}
      </code>
      {known ? null : (
        <span className="text-muted" data-testid={`${testId}-help`}>
          {' '}
          ({RUNNER_COMMAND_HELP})
        </span>
      )}
    </>
  );
}
