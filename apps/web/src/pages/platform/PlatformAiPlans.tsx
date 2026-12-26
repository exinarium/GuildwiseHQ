import type { AiPlanCapacityRow } from '@aom/shared';
import { useState } from 'react';
import { usePlatformAiPlans, useSetAiPlanCapacity } from '../../api/queries/ai-capacity.ts';
import {
  AGENTS_COL,
  DEFAULT_COL,
  OPERATOR_LEAD,
  OPERATOR_TITLE,
  PLAN_COL,
  PROVIDER_COL,
  RESET,
  SAVE,
  WHOLE_NUMBER,
} from '../../components/ai-capacity/words.ts';
import { Button } from '../../components/ui/Button.tsx';
import { ErrorBox, ListSkeleton } from '../../components/ui.tsx';

const valid = (v: string) => /^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 50;

function Row({ row }: { row: AiPlanCapacityRow }) {
  const [value, setValue] = useState(String(row.agentsAtOnce));
  const set = useSetAiPlanCapacity();
  const bad = !valid(value);
  return (
    <tr data-testid={`ai-plan-row-${row.id}`}>
      <td>{row.provider}</td>
      <td>{row.label}</td>
      <td>
        <input
          aria-label={`${AGENTS_COL}: ${row.label}`}
          className="w-16 rounded-control border border-line px-1"
          inputMode="numeric"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        {bad && (
          <p role="alert" className="text-xs text-danger-soft-fg">
            {WHOLE_NUMBER}
          </p>
        )}
        <ErrorBox error={set.error} />
      </td>
      <td>{row.defaultAgentsAtOnce}</td>
      <td className="flex gap-1">
        <Button
          size="sm"
          variant="primary"
          disabled={bad}
          loading={set.isPending}
          onClick={() => set.mutate({ planId: row.id, agentsAtOnce: Number(value) })}
        >
          {SAVE}
        </Button>
        <Button
          size="sm"
          disabled={!row.overridden || set.isPending}
          onClick={() => {
            setValue(String(row.defaultAgentsAtOnce));
            set.mutate({ planId: row.id, agentsAtOnce: null });
          }}
        >
          {RESET}
        </Button>
      </td>
    </tr>
  );
}

/** The operator's capacity table: how many agents each AI plan runs at once. */
export function PlatformAiPlans() {
  const q = usePlatformAiPlans();
  return (
    <section className="flex flex-col gap-3">
      <h1 className="text-2xl font-semibold">{OPERATOR_TITLE}</h1>
      <p className="text-sm text-muted">{OPERATOR_LEAD}</p>
      {q.isPending && <ListSkeleton />}
      <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      {q.data && (
        <table className="text-sm">
          <thead>
            <tr>
              <th className="text-left">{PROVIDER_COL}</th>
              <th className="text-left">{PLAN_COL}</th>
              <th className="text-left">{AGENTS_COL}</th>
              <th className="text-left">{DEFAULT_COL}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data.map((r) => (
              <Row key={`${r.id}:${r.agentsAtOnce}`} row={r} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
