import type { CiDefinition, CiImportItem, CiImportProposalDto } from '@aom/shared';
import { useState } from 'react';
import { Button, Callout } from '../ui.tsx';
import { CiJobEditor } from './CiChecksBlock.tsx';

/**
 * The review of an import from a repository's own CI: what was imported, what was skipped or needs a decision (nothing is
 * dropped silently), what changes over the current CI checks, and the editor seeded with the proposal. Nothing is stored
 * until Save; a saved import waits for the Owner's approval like any change.
 */

const where = (i: CiImportItem) =>
  [i.file.split('/').pop() || i.file, i.job, i.step].filter((x): x is string => !!x).join(' → ');

function ItemList({ title, items }: { title: string; items: CiImportItem[] }) {
  if (!items.length) return null;
  return (
    <div className="text-sm">
      <div className="font-medium">
        {title} ({items.length})
      </div>
      <ul className="ml-4 list-disc">
        {items.map((i, n) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: items are a fixed list from one import
            key={n}
            data-testid="ci-import-item"
            data-decision={i.decision}
          >
            <span className="text-muted">{where(i)}</span>: {i.detail}{' '}
            <span className="rounded-full bg-surface-2 px-2 text-xs text-subtle">
              {i.countsStep ? 'not imported' : 'imported, check it'}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function CiImportReview({
  proposal,
  saving,
  onSave,
  onCancel,
}: {
  proposal: CiImportProposalDto;
  saving?: boolean;
  onSave: (d: CiDefinition) => void;
  onCancel: () => void;
}) {
  const [replace, setReplace] = useState(false);
  const p = proposal;
  if (p.status === 'no_workflows')
    return (
      <div className="mt-3 space-y-2" data-testid="ci-import-review">
        <Callout tone="info" data-testid="ci-import-none">
          {p.message}
        </Callout>
        {p.skippedFiles.map((f) => (
          <Callout key={f.path} tone="danger" data-testid="ci-import-file-skipped">
            {f.path}: {f.reason}
          </Callout>
        ))}
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Close
        </Button>
      </div>
    );
  const fileCount = p.files.length;
  const initial: CiDefinition = p.definition ?? {
    version: 1,
    repo: p.repoName,
    jobs: [{ name: 'Job 1', services: [], secrets: [], steps: [{ name: 'Step 1', run: '' }] }],
  };
  const decisions = p.items.filter((i) => i.decision === 'needs_decision');
  const skipped = p.items.filter((i) => i.decision === 'skipped');
  return (
    <div className="mt-3 space-y-3" data-testid="ci-import-review">
      <div className="text-sm">
        <div className="font-medium">
          From {p.sourceLabel}: {p.branch} at <code className="font-mono">{p.commit.shortSha}</code>
        </div>
        <div className="text-muted" data-testid="ci-import-counts">
          {p.totals.importedSteps} steps imported, {p.totals.listedSteps} listed below, of{' '}
          {p.totals.workflowSteps} steps in {fileCount} workflow {fileCount === 1 ? 'file' : 'files'}
        </div>
      </div>
      {p.message && <Callout tone="warning">{p.message}</Callout>}
      {p.files
        .filter((f) => f.error)
        .map((f) => (
          <Callout key={f.path} tone="danger" data-testid="ci-import-file-error">
            {f.error}. Its steps are not counted.
          </Callout>
        ))}
      {p.skippedFiles.map((f) => (
        <Callout key={f.path} tone="danger" data-testid="ci-import-file-skipped">
          {f.path}: {f.reason}
        </Callout>
      ))}
      <ItemList title="Needs your decision" items={decisions} />
      <ItemList title="Skipped" items={skipped} />
      {!p.definition && (
        <p className="text-sm text-muted">No job could be proposed: start from an empty job, or cancel.</p>
      )}
      {p.existing && (
        <div
          className="space-y-2 rounded-control border border-line p-3 text-sm"
          data-testid="ci-import-changes"
        >
          <div className="font-medium">What changes</div>
          <ul className="ml-4 list-disc">
            {p.changes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="ci-import-replace"
              checked={replace}
              onChange={(e) => setReplace(e.target.checked)}
            />
            Replace the current CI checks of {p.repoName} (they will need the Owner's approval again)
          </label>
        </div>
      )}
      <CiJobEditor
        initial={initial}
        saving={saving}
        saveDisabled={!!p.existing && !replace}
        onSave={onSave}
        onCancel={onCancel}
      />
    </div>
  );
}
