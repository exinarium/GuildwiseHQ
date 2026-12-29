import { SHORT_CLI_RE } from '@aom/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { usePairingCode } from '../../api/queries/workstations.ts';
import { copyText } from '../../lib/secure.ts';
import { formatDateTime } from '../../lib/time.ts';
import { Button, Dialog, ErrorBox, useToast } from '../ui.tsx';

/** The short command of the default install. */
const PROGRAM = 'guildwise-runner';

/**
 * The pairing command as typed on a computer where the Guildwise app is installed: its short command
 * (`guildwise-runner`, or `guildwise-runner-<name>` for a named install), never a placeholder, so it runs as copied.
 */
export function pairCommand(code: string, origin: string = location.origin, instance?: string): string {
  const program = instance ? `${PROGRAM}-${instance}` : PROGRAM;
  if (!SHORT_CLI_RE.test(program)) throw new Error(`not an install name: ${instance}`);
  return `${program} pair --server ${origin} --code ${code} --name "My computer"`;
}

/** The help beside the pairing command: the named-install form in words, never a command to copy. */
export const PAIR_HELP = {
  run: 'Run it in a terminal on that computer, where the Guildwise app is installed.',
  named: 'For a named install, put its name after guildwise-runner, for example',
  notFound:
    'If the terminal does not find the command, use Add a computer instead: it installs the Guildwise app and pairs it in one step.',
  updates: 'This page updates when the Guildwise app connects. If it has not after a minute,',
  restart: 'restart it',
} as const;

export function PairDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const gen = usePairingCode();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const code = gen.data?.code;
  const cmd = code ? pairCommand(code) : '';
  const copy = async () => {
    const ok = await copyText(cmd);
    setCopied(ok);
    if (ok) toast.success('Command copied');
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          gen.reset();
          setCopied(false);
        }
      }}
      title="Pair with a code"
      description="Generate a one-time code, then run the command on the computer your team will work on."
    >
      {!code && (
        <div className="flex flex-col gap-4">
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
            <li>Generate a one-time code.</li>
            <li>Run the command it shows on the computer your team will work on.</li>
            <li>Wait for the connection: this page updates when the Guildwise app connects.</li>
          </ol>
          <ErrorBox error={gen.error} />
          <Button
            variant="primary"
            onClick={() => gen.mutate()}
            disabled={gen.isPending}
            className="self-start"
          >
            Generate pairing code
          </Button>
        </div>
      )}
      {code && (
        <div className="flex flex-col gap-3">
          <p
            className="rounded-card bg-sunken py-4 text-center font-mono text-3xl font-semibold tracking-widest text-fg"
            data-testid="pairing-code"
          >
            {code}
          </p>
          <p className="text-sm text-muted">Expires {formatDateTime(gen.data?.expiresAt)}. Shown once.</p>
          <pre
            data-testid="pair-command"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard reachable
            tabIndex={0}
            className="overflow-x-auto rounded-control bg-ink p-2 font-mono text-xs text-ink-strong"
          >
            {cmd}
          </pre>
          <Button onClick={copy} className="self-start">
            {copied ? 'Copied' : 'Copy command'}
          </Button>
          <p className="text-xs text-subtle" data-testid="pair-command-help">
            {/* runner-command-text: an example of a named install, explained by the text beside it */}
            {PAIR_HELP.run} {PAIR_HELP.named} <code className="font-mono">guildwise-runner-uat pair …</code>.{' '}
            {PAIR_HELP.notFound} {PAIR_HELP.updates}{' '}
            <Link to="/help/troubleshooting#workstation-disconnected" className="underline">
              {PAIR_HELP.restart}
            </Link>
            .
          </p>
        </div>
      )}
    </Dialog>
  );
}
