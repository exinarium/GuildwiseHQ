import { useState } from 'react';
import { usePairingCode } from '../../api/queries/workstations.ts';
import { copyText } from '../../lib/secure.ts';
import { formatDateTime } from '../../lib/time.ts';
import { Button, Dialog, ErrorBox, useToast } from '../ui.tsx';
import { anyRunnerCommand, RunnerCommand } from './RunnerCommand.tsx';

export function pairCommand(code: string, origin: string = location.origin): string {
  return `${anyRunnerCommand(`pair --server ${origin} --code ${code} --name`)} "My workstation"`;
}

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
      description="Generate a one-time code, then run the command on the machine that will host your agents."
    >
      {!code && (
        <div className="flex flex-col gap-4">
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
            <li>Generate a one-time code.</li>
            <li>Run the command it shows on the machine that will host your agents.</li>
            <li>Wait for the connection: this page updates when the runner connects.</li>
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
            className="overflow-x-auto rounded-control bg-side p-2 font-mono text-xs text-side-strong"
          >
            {cmd}
          </pre>
          <Button onClick={copy} className="self-start">
            {copied ? 'Copied' : 'Copy command'}
          </Button>
          <p className="text-xs text-subtle">
            Then run <RunnerCommand w={null} sub="start" />. This page updates when it connects. The older
            name <code className="font-mono">aom-runner</code> still works too.
          </p>
        </div>
      )}
    </Dialog>
  );
}
