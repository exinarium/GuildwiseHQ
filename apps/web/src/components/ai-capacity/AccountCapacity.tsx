import { AI_PLAN_PROVIDER_WORDS, type AiCapacityAccount, type AiPlanId, aiPlanRow } from '@aom/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useAiCapacity, useAiPlans, useSetAiPlanChoice } from '../../api/queries/ai-capacity.ts';
import { Button } from '../ui/Button.tsx';
import { ErrorBox, Skeleton } from '../ui.tsx';
import {
  agentsAtOnce,
  BASED_ON_PLAN,
  CHOOSE_YOUR_PLAN,
  LOAD_FAILED,
  pickText,
  pickTitle,
  RUN_OUT_TITLE,
  RUN_OUT_WAIT,
  RUN_OUT_WAIT_TEXT,
  roomFor,
  SAVE,
  TRY_AGAIN,
} from './words.ts';

const providerName = (a: AiCapacityAccount): string =>
  AI_PLAN_PROVIDER_WORDS[a.candidates[0] ? aiPlanRow(a.candidates[0]).provider : 'claude'].name;

/** The plan picker: shown when the computer cannot read the plan of one of the viewer's accounts. */
export function PlanPicker({ account }: { account: AiCapacityAccount }) {
  const plans = useAiPlans();
  const save = useSetAiPlanChoice(account.workstationId);
  const [choice, setChoice] = useState<AiPlanId | null>(null);
  const numberOf = (id: AiPlanId) =>
    plans.data?.find((p) => p.id === id)?.agentsAtOnce ?? aiPlanRow(id).defaultAgentsAtOnce;
  if (account.scope === 'direct') return null;
  const scope = account.scope;
  return (
    <fieldset
      className="flex flex-col gap-2 rounded-control border border-line p-3 text-sm"
      data-testid="plan-picker"
    >
      <legend className="font-semibold text-fg">{pickTitle(providerName(account))}</legend>
      <p className="text-muted">{pickText(account.email ?? account.key)}</p>
      {account.candidates.map((id) => (
        <label key={id} className="flex items-center gap-2">
          <input
            type="radio"
            name={`plan-${account.workstationId}-${scope}-${account.key}`}
            value={id}
            checked={choice === id}
            onChange={() => setChoice(id)}
          />
          <span>
            {aiPlanRow(id).label} · {agentsAtOnce(numberOf(id))}
          </span>
        </label>
      ))}
      <ErrorBox error={save.error} />
      <div>
        <Button
          variant="primary"
          disabled={!choice}
          loading={save.isPending}
          onClick={() => choice && save.mutate({ scope, account: account.key, planId: choice })}
        >
          {SAVE}
        </Button>
      </div>
    </fieldset>
  );
}

/** One account's number: known, API key, or the picker. */
export function AccountPlanLine({ account }: { account: AiCapacityAccount }) {
  if (account.agentsAtOnce !== null && account.planLabel)
    return (
      <p className="text-sm text-muted" data-testid="account-plan-line">
        {account.planLabel} · {agentsAtOnce(account.agentsAtOnce)}
      </p>
    );
  if (account.candidates.length > 0) return <PlanPicker account={account} />;
  return null;
}

/** While the computer has not reported the account yet, ask again soon so the waiting state ends by itself. */
const WAITING_POLL_MS = 2000;

/**
 * The fr-14 capacity block of the sign-in done state: the account just connected, matched by scope and key on the
 * computer it was signed in on (any of the viewer's computers when that is not given).
 */
export function AccountCapacity({
  scope,
  accountKey = 'main',
  workstationId,
}: {
  scope: AiCapacityAccount['scope'];
  accountKey?: string;
  workstationId?: string;
}) {
  const matches = (a: AiCapacityAccount) =>
    a.scope === scope && a.key === accountKey && (!workstationId || a.workstationId === workstationId);
  const cap = useAiCapacity({
    refetchInterval: (data) => (data && !data.accounts.some(matches) ? WAITING_POLL_MS : 5000),
  });
  if (cap.isPending) return <Skeleton className="h-4 w-48" />;
  if (cap.isError)
    return (
      <div role="alert" className="text-sm">
        <p>{LOAD_FAILED}</p>
        <Button size="sm" onClick={() => void cap.refetch()}>
          {TRY_AGAIN}
        </Button>
      </div>
    );
  const account = cap.data.accounts.find(matches);
  // Not reported yet: the computer sends its sign-ins in a moment.
  if (!account) return <Skeleton className="h-4 w-48" />;
  if (account.agentsAtOnce !== null && account.planId === 'api_key')
    return (
      <p data-testid="account-capacity" className="text-sm">
        {account.planLabel} · {agentsAtOnce(account.agentsAtOnce)}
      </p>
    );
  if (account.agentsAtOnce !== null)
    return (
      <div data-testid="account-capacity" className="rounded-control border border-line p-3">
        <p className="font-semibold">{roomFor(account.agentsAtOnce)}</p>
        <p className="text-sm text-muted">{BASED_ON_PLAN}</p>
      </div>
    );
  return <PlanPicker account={account} />;
}

/** s-05 "When the plan runs out": the one way in force (agents wait for the reset). */
export function RunOutCard() {
  return (
    <section
      aria-label={RUN_OUT_TITLE}
      data-testid="run-out-card"
      className="rounded-control border border-line p-3 text-sm"
    >
      <h3 className="font-semibold text-fg">{RUN_OUT_TITLE}</h3>
      <p className="mt-1 font-medium text-fg">{RUN_OUT_WAIT}</p>
      <p className="text-muted">{RUN_OUT_WAIT_TEXT}</p>
    </section>
  );
}

/** "Choose your plan", under an unknown number, when the viewer has an account whose plan they can choose. */
export function ChoosePlanLink() {
  const cap = useAiCapacity();
  if (!cap.data?.accounts?.some((a) => a.candidates.length > 0)) return null;
  return (
    <Link
      to="/integrations"
      className="font-medium text-brand-text hover:underline"
      data-testid="choose-plan"
    >
      {CHOOSE_YOUR_PLAN}
    </Link>
  );
}

/** The viewer's accounts on one computer and scope, with their number or the picker (AI runtime section). */
export function ComputerPlans({
  workstationId,
  scope,
}: {
  workstationId: string;
  scope: AiCapacityAccount['scope'];
}) {
  const cap = useAiCapacity();
  const mine = (cap.data?.accounts ?? []).filter(
    (a) => a.workstationId === workstationId && a.scope === scope,
  );
  if (mine.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid={`computer-plans-${scope}`}>
      {mine.map((a) => (
        <div key={`${a.scope}|${a.key}`}>
          {a.email && <p className="text-xs text-muted">{a.email}</p>}
          <AccountPlanLine account={a} />
        </div>
      ))}
    </div>
  );
}
