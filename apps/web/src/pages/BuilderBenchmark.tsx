import {
  BENCHMARK_TOO_FEW,
  type BenchmarkCell,
  type BuilderBenchmarkQuery,
  benchmarkMetricText,
} from '@aom/shared';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { builderBenchmarkCsvUrl, useBuilderBenchmark } from '../api/queries/benchmark.ts';
import { useProjects } from '../api/queries/projects.ts';
import { HelpHint } from '../components/help/HelpHint.tsx';
import { ErrorBox, PageHeader, PageSkeleton, Panel, Select, TextInput } from '../components/ui.tsx';
import { getLastProjectKey } from '../lib/lastProject.ts';
import { money } from '../lib/money.ts';
import { usePageTitle } from '../lib/usePageTitle.ts';

const SIZE_LABEL: Record<string, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
  unsized: 'Unsized',
};
const iso = (d: Date) => d.toISOString().slice(0, 10);
type Preset = 'last90' | 'last30' | 'custom';

/** One cell: the card counts, then the five metrics, each with its n. */
function Cell({ cell, currency }: { cell: BenchmarkCell | undefined; currency: string }) {
  if (!cell) return <span className="text-muted">-</span>;
  const lines: Array<[string, string]> = [
    ['Median time to done', benchmarkMetricText(cell.medianHoursToDone, (v) => `${v.toFixed(1)} h`)],
    [
      'Cost per accepted card (all roles)',
      benchmarkMetricText(cell.costPerAcceptedMicros, (v) => money(v, currency)),
    ],
    ['Rework rounds (mean)', benchmarkMetricText(cell.reworkRounds, (v) => v.toFixed(2))],
    [
      'First-pass review approval',
      benchmarkMetricText(cell.firstPassApproval, (v) => `${Math.round(v * 100)}%`),
    ],
    ['Test failures (mean)', benchmarkMetricText(cell.testFailures, (v) => v.toFixed(2))],
  ];
  return (
    <div data-too-few={cell.tooFew ? 'true' : 'false'} className="flex flex-col gap-1 text-sm">
      <div className="font-medium">
        {cell.cards} {cell.cards === 1 ? 'card' : 'cards'} ({cell.accepted} accepted, {cell.cancelled}{' '}
        cancelled), {cell.shifts} builder {cell.shifts === 1 ? 'shift' : 'shifts'}
      </div>
      {cell.tooFew && (
        <div className="text-muted">
          {BENCHMARK_TOO_FEW} (n={cell.cards})
        </div>
      )}
      {lines.map(([label, text]) => (
        <div key={label} className="tnum">
          <span className="text-muted">{label}: </span>
          {text}
        </div>
      ))}
    </div>
  );
}

export function BuilderBenchmark() {
  usePageTitle('Builder benchmark');
  const projects = useProjects();
  const [preset, setPreset] = useState<Preset>('last90');
  const [custom, setCustom] = useState<BuilderBenchmarkQuery>({});
  const [picked, setPicked] = useState<string | null>(null);
  const [riskTier, setRiskTier] = useState<'' | 'small' | 'large'>('');
  // The project defaults to the last opened one when it is in the list, else all projects.
  const lastKey = getLastProjectKey();
  const fallback = projects.data?.find((p) => p.key === lastKey)?.id ?? '';
  const projectId = picked ?? fallback;
  const now = new Date();
  const range: BuilderBenchmarkQuery =
    preset === 'custom'
      ? custom
      : preset === 'last30'
        ? { from: iso(new Date(now.getTime() - 29 * 86_400_000)), to: iso(now) }
        : {};
  const query: BuilderBenchmarkQuery = {
    ...range,
    ...(projectId ? { projectId } : {}),
    ...(riskTier ? { riskTier } : {}),
  };
  const q = useBuilderBenchmark(query);

  const head = <PageHeader title="Builder benchmark" />;
  if (q.isPending)
    return (
      <div>
        {head}
        <PageSkeleton label="Loading the builder benchmark" panels={2} />
      </div>
    );
  if (q.isError)
    return (
      <div>
        {head}
        <ErrorBox error={q.error} onRetry={() => q.refetch()} />
      </div>
    );
  const r = q.data;
  const cellOf = (model: string, size: string) => r.cells.find((c) => c.model === model && c.size === size);
  const effortCellOf = (model: string, effort: string, size: string) =>
    r.effortCells.find((c) => c.model === model && c.effort === effort && c.size === size);
  const slug = (v: string) => v.replace(/\s+/g, '-');
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Builder benchmark"
        back={{ to: '/costs', label: 'Costs' }}
        sub={
          <span className="tnum" data-testid="benchmark-range">
            {r.from} to {r.to} · {r.timezone}
          </span>
        }
        actions={
          <>
            <HelpHint article="budgets-and-costs#builder-benchmark" label="About the builder benchmark">
              {`Builder models compared on finished cards, by card size. Rows split by the effort each builder shift was started with. Every value shows how many cards it rests on; a cell with fewer than ${r.minSample} cards is marked too few to compare.`}
            </HelpHint>
            <a
              href={builderBenchmarkCsvUrl(query)}
              download
              data-testid="benchmark-export"
              className="inline-flex h-9 items-center gap-2 rounded-control border border-control bg-surface px-3 text-sm font-medium text-fg hover:bg-sunken [@media(pointer:coarse)]:h-11"
            >
              <Download aria-hidden="true" className="size-4" />
              Export CSV
            </a>
          </>
        }
      />
      <div className="flex flex-wrap items-end gap-3" role="group" aria-label="Filters">
        {(
          [
            ['last90', 'Last 90 days'],
            ['last30', 'Last 30 days'],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            aria-pressed={preset === k}
            onClick={() => setPreset(k)}
            className={`h-9 rounded-full border px-3.5 text-sm font-medium [@media(pointer:coarse)]:h-11 ${preset === k ? 'border-brand bg-brand-soft text-brand-soft-fg' : 'border-control bg-surface text-muted hover:bg-sunken'}`}
          >
            {label}
          </button>
        ))}
        <div className="w-40">
          <TextInput
            label="From"
            type="date"
            value={r.from}
            onChange={(e) => {
              setPreset('custom');
              setCustom({ from: e.target.value, to: r.to });
            }}
          />
        </div>
        <div className="w-40">
          <TextInput
            label="To"
            type="date"
            value={r.to}
            onChange={(e) => {
              setPreset('custom');
              setCustom({ from: r.from, to: e.target.value });
            }}
          />
        </div>
        <div className="w-56">
          <Select label="Project" value={projectId} onChange={(e) => setPicked(e.target.value)}>
            <option value="">All projects</option>
            {(projects.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.key} {p.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="w-40">
          <Select
            label="Risk tier"
            value={riskTier}
            onChange={(e) => setRiskTier(e.target.value as '' | 'small' | 'large')}
          >
            <option value="">Any</option>
            <option value="small">Small</option>
            <option value="large">Large</option>
          </Select>
        </div>
      </div>
      <Panel>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left align-top" data-testid="benchmark-table">
            <thead>
              <tr>
                <th scope="col" className="p-2 text-sm">
                  Builder model
                </th>
                {r.sizes.map((s) => (
                  <th key={s} scope="col" className="p-2 text-sm">
                    {SIZE_LABEL[s] ?? s}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {r.models.flatMap((m) => [
                <tr key={m} className="border-t border-control align-top">
                  <th scope="row" className="p-2 text-sm font-medium">
                    {m} <span className="font-normal text-muted">(all efforts)</span>
                  </th>
                  {r.sizes.map((s) => (
                    <td key={s} className="p-2" data-testid={`benchmark-cell-${m}-${s}`}>
                      <Cell cell={cellOf(m, s)} currency={r.currency} />
                    </td>
                  ))}
                </tr>,
                ...r.efforts
                  .filter((e) => r.effortCells.some((c) => c.model === m && c.effort === e))
                  .map((e) => (
                    <tr key={`${m}-${e}`} className="border-t border-control/50 align-top">
                      <th scope="row" className="p-2 pl-6 text-sm font-normal">
                        {e}
                      </th>
                      {r.sizes.map((s) => (
                        <td key={s} className="p-2" data-testid={`benchmark-cell-${m}-${slug(e)}-${s}`}>
                          <Cell cell={effortCellOf(m, e, s)} currency={r.currency} />
                        </td>
                      ))}
                    </tr>
                  )),
              ])}
            </tbody>
          </table>
        </div>
        {r.models.length === 0 && (
          <p className="p-2 text-sm text-muted">No finished cards with a builder shift in this range.</p>
        )}
      </Panel>
      <p className="text-sm text-muted" data-testid="benchmark-included">
        Included cards: {r.includedCards}. Cost covers every role's shifts on the card. Time is wall clock
        from the first build shift to done.
      </p>
    </div>
  );
}
