import type { ComputerWaitDto } from '@aom/shared';
import { Link } from 'react-router';
import { HELD_ID_RE, LocalCommand } from './LocalCommand.tsx';
import { Button, Callout, Spinner } from './ui.tsx';
import { RunnerCommand, runnerCommandString, useWorkstationCli } from './workstations/RunnerCommand.tsx';

/**
 * What a computer does with a command the page waits on (the save of an environment, a try, an update), built only from
 * the existing hold parts: the card page callout, `LocalCommand` (mono box + copy) and `RunnerCommand`. Computer details
 * (name, commands, Desk item) are only there for that computer's owner; everyone else reads a plain sentence.
 */
export function ComputerWaitNotice({
  wait,
  subject = 'The steps',
  onSaveAgain,
  saveAgainLabel = 'Save again',
  saveAgainBusy = false,
  closable = false,
  doing = 'save',
  testId = 'computer-wait',
}: {
  wait: ComputerWaitDto;
  /** What the page waits on: a save (nothing written yet) or a look at the computer (try again). */
  doing?: 'save' | 'look';
  /** What waits, as the start of a sentence ("The steps", "This try", "This update"). */
  subject?: string;
  /** Refused, expired, not connected, no answer: send it once more. */
  onSaveAgain?: (() => void) | undefined;
  saveAgainLabel?: string;
  saveAgainBusy?: boolean;
  /** The notice is in a dialog that may be closed while it waits. */
  closable?: boolean;
  testId?: string;
}) {
  const c = wait.computer;
  const cli = useWorkstationCli(c?.workstationId);
  const name = c?.name ?? null;
  const again = onSaveAgain ? (
    <Button size="sm" onClick={onSaveAgain} loading={saveAgainBusy} data-testid={`${testId}-save-again`}>
      {saveAgainLabel}
    </Button>
  ) : null;
  const common = { 'data-testid': testId, 'data-state': wait.state };

  if (wait.state === 'sending' || wait.state === 'writing') {
    return (
      <div className="flex items-center gap-2 text-sm text-muted" role="status" {...common}>
        <Spinner inline label="Saving" />
        {wait.state === 'writing'
          ? 'Approved. Saving the files...'
          : `Sent to ${name ?? 'the computer that keeps the project files'}. Waiting for its answer...`}
      </div>
    );
  }

  if (wait.state === 'refused' || wait.state === 'expired') {
    return (
      <Callout tone="danger" role="alert" actions={again} {...common}>
        {wait.state === 'refused'
          ? `The save was refused on ${name ?? 'the computer'}. Nothing was written.`
          : `The approval on ${name ?? 'the computer'} ran out after 24 hours. Nothing was written.`}
      </Callout>
    );
  }

  if (wait.state === 'not_connected' || wait.state === 'no_answer') {
    const look = doing === 'look';
    const start =
      wait.state === 'not_connected'
        ? `${name ?? (look ? 'The computer' : 'The computer that keeps the project files')} is not connected`
        : `${name ?? 'The computer'} has not answered for a minute`;
    const end = look
      ? wait.state === 'not_connected'
        ? '. Connect it, then try again.'
        : '. Check that it is on and connected, then try again.'
      : wait.state === 'not_connected'
        ? ', so nothing was written. Connect it, then save again.'
        : '. Nothing was written yet. Check that it is on and connected, then save again.';
    return (
      <Callout tone="warning" role="status" actions={again} {...common}>
        {`${start}${end}`}
      </Callout>
    );
  }

  // held
  if (!c) {
    return (
      <Callout tone="warning" role="status" {...common}>
        Waiting for an approval on the computer that keeps the project files. Its owner approves it there.
        {closable ? ' You can close this window.' : ''}
      </Callout>
    );
  }
  const holdId = c.holdId && HELD_ID_RE.test(c.holdId) ? c.holdId : null;
  const approveText = holdId ? runnerCommandString(cli, `approve ${holdId}`) : null;
  const known = !!cli?.localAuthority;
  return (
    <Callout tone="warning" role="status" title={`Waiting for your approval on ${c.name}`} {...common}>
      <div className="flex flex-col gap-2">
        <p>
          {subject} are ready. {c.name} writes them only after you approve there. Nothing is written until
          then.
        </p>
        {!c.online && (
          <p data-testid={`${testId}-offline`}>
            {c.name} is offline. It still waits there, and this updates when it connects again.
          </p>
        )}
        {c.reason === 'setup' && (
          <>
            <p data-testid={`${testId}-reason`}>
              First finish the first-time questions on {c.name}: approving waits for them.
            </p>
            <SubCommand
              cli={cli}
              known={known}
              sub="setup"
              sentence={`On ${c.name}, run this once in a terminal:`}
              testId={`${testId}-setup-command`}
            />
          </>
        )}
        {holdId &&
          (known || !c.approveCommand ? (
            <SubCommand
              cli={cli}
              known={known}
              sub={`approve ${holdId}`}
              sentence={
                c.reason === 'setup'
                  ? `Then approve it on ${c.name}:`
                  : `On ${c.name}, paste this into a terminal. It shows exactly what will be written and asks you once more.`
              }
              testId={`${testId}-approve-command`}
            />
          ) : (
            <LocalCommand
              command={c.approveCommand}
              kind="held"
              heldId={holdId}
              sentence={
                c.reason === 'setup'
                  ? `Then approve it on ${c.name}:`
                  : `On ${c.name}, paste this into a terminal. It shows exactly what will be written and asks you once more.`
              }
              testId={`${testId}-approve-command`}
              fallback={approveText}
            />
          ))}
        <p>
          <Link
            to={`/settings/computers/${c.workstationId}/approvals`}
            className="font-medium underline"
            data-testid={`${testId}-approvals`}
          >
            Open approvals page
          </Link>
          {c.deskItemId && (
            <>
              {' · '}
              <Link
                to={`/desk#desk-item-${c.deskItemId}`}
                className="font-medium underline"
                data-testid={`${testId}-desk`}
              >
                Desk item
              </Link>
            </>
          )}
        </p>
        {closable && (
          <p className="text-xs">
            You can close this window. The environment shows as saved here once it is approved.
          </p>
        )}
      </div>
    </Callout>
  );
}

/** A runner command of that computer: with a copy button when its command is known, else the placeholder and help. */
function SubCommand({
  cli,
  known,
  sub,
  sentence,
  testId,
}: {
  cli: ReturnType<typeof useWorkstationCli>;
  known: boolean;
  sub: string;
  sentence: string;
  testId: string;
}) {
  const text = runnerCommandString(cli, sub);
  if (known)
    return (
      <LocalCommand
        command={text}
        kind="held"
        sentence={sentence}
        testId={testId}
        fallback={<RunnerCommand w={cli} sub={sub} testId={testId} />}
      />
    );
  return (
    <p>
      {sentence} <RunnerCommand w={cli} sub={sub} testId={testId} />
    </p>
  );
}
