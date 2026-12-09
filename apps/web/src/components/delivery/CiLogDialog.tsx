import { type CiRunDto, formatBytes } from '@aom/shared';
import { Download } from 'lucide-react';
import { ApiError } from '../../api/client.ts';
import { useCiRunLog } from '../../api/queries/ci-log.ts';
import { Button, Callout, Dialog } from '../ui.tsx';
import { CopyButton } from './connect/CopyButton.tsx';

/**
 * The full log of one CI job, read live from the computer that ran it (masked there, at most its last 1 MiB). Nothing is
 * kept: it is read again each time the dialog opens.
 */

const ERROR_TITLE: Record<string, string> = {
  workstation_offline: 'The computer is offline',
  timeout: 'No answer in time',
  ci_log_missing: 'The log is no longer on the computer',
  runner_outdated: 'The computer needs an update',
  ci_log_none: 'This job has no log',
};
const RETRYABLE = new Set(['workstation_offline', 'timeout']);

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'job';

function download(name: string, text: string) {
  const href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.click();
  URL.revokeObjectURL(href);
}

export function CiLogDialog({
  projectId,
  run,
  job,
  jobName,
  open,
  onOpenChange,
}: {
  projectId: string;
  run: CiRunDto;
  job: number;
  jobName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const log = useCiRunLog(projectId, run.id, job, open);
  const computer = log.data?.computer ?? run.workstationName ?? 'the computer';
  const err = log.error as Error | null;
  const code = err instanceof ApiError ? err.code : 'unknown';
  const fileName = `ci-${slug(run.repoName)}-${run.shortCommit}-${slug(jobName)}.log`;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      title={`Full log: ${jobName}`}
      description={`${run.repoName} · ${run.shortCommit} · on ${computer}`}
      footer={
        log.data ? (
          <div className="flex flex-wrap justify-end gap-2">
            <CopyButton text={log.data.text} testId="ci-full-log-copy" />
            <Button
              size="sm"
              data-testid="ci-full-log-download"
              onClick={() => download(fileName, log.data?.text ?? '')}
            >
              <Download aria-hidden="true" className="size-4" />
              Download
            </Button>
          </div>
        ) : undefined
      }
    >
      {log.isFetching && !log.data && (
        <p className="text-sm text-subtle" data-testid="ci-full-log-loading" role="status">
          Reading the log on {computer}…
        </p>
      )}
      {err && !log.isFetching && (
        <Callout
          tone="danger"
          role="alert"
          data-testid="ci-full-log-error"
          data-code={code}
          title={ERROR_TITLE[code] ?? 'The log could not be read'}
          actions={
            RETRYABLE.has(code) ? (
              <Button size="sm" data-testid="ci-full-log-retry" onClick={() => void log.refetch()}>
                Try again
              </Button>
            ) : undefined
          }
        >
          {err.message}
        </Callout>
      )}
      {log.data && (
        <div className="space-y-2">
          {log.data.truncated && (
            <Callout tone="warning" data-testid="ci-full-log-truncated">
              The log is {formatBytes(log.data.totalBytes)}: this shows its last{' '}
              {formatBytes(log.data.shownBytes)}.
            </Callout>
          )}
          <pre
            data-testid="ci-full-log"
            className="max-h-[70vh] overflow-auto whitespace-pre rounded bg-sunken p-2 font-mono text-xs"
          >
            {log.data.text}
          </pre>
        </div>
      )}
    </Dialog>
  );
}
