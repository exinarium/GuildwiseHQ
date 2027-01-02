import { AI_PLAN_PROVIDER_WORDS, AI_PLAN_PROVIDERS } from '@aom/shared';
import { useAiPlans } from '../api/queries/ai-capacity.ts';
import {
  AGENTS_COL,
  LOAD_FAILED,
  PLAN_COL,
  PLAN_RULES_LEAD,
  PLAN_RULES_PLACEHOLDER,
  PLANS_TITLE,
  TRY_AGAIN,
} from '../components/ai-capacity/words.ts';
import { Button } from '../components/ui/Button.tsx';
import { Skeleton } from '../components/ui.tsx';

/** "What each plan allows": a short part per AI company, its plans with the number of agents at once, and its rules. */
export function AiPlans() {
  const plans = useAiPlans();
  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-4 p-4">
      <h1 className="text-2xl font-semibold">{PLANS_TITLE}</h1>
      <p>{PLAN_RULES_LEAD}</p>
      {plans.isPending && <Skeleton className="h-24 w-full" />}
      {plans.isError && (
        <div role="alert" className="text-sm">
          <p>{LOAD_FAILED}</p>
          <Button size="sm" onClick={() => void plans.refetch()}>
            {TRY_AGAIN}
          </Button>
        </div>
      )}
      {plans.data &&
        AI_PLAN_PROVIDERS.map((provider) => {
          const words = AI_PLAN_PROVIDER_WORDS[provider];
          const rows = plans.data.filter((p) => p.provider === provider);
          return (
            <section
              key={provider}
              aria-label={words.name}
              data-testid={`plans-${provider}`}
              className="rounded-control border border-line p-3"
            >
              <h2 className="text-lg font-semibold">{words.name}</h2>
              <p className="text-sm text-muted">{words.line}</p>
              <table className="mt-2 w-full text-sm">
                <thead>
                  <tr>
                    <th className="text-left">{PLAN_COL}</th>
                    <th className="text-right">{AGENTS_COL}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td>{r.label}</td>
                      <td className="text-right">{r.agentsAtOnce}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-sm">{PLAN_RULES_PLACEHOLDER(words.name)}</p>
            </section>
          );
        })}
    </main>
  );
}
