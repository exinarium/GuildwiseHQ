import { DEVOPS_FALLBACK, devopsNameOr, type ToolPolicy, type ToolRow } from '@aom/shared';
import { Box } from 'lucide-react';
import { Link } from 'react-router';
import { useDevopsNames } from '../api/queries/agents.ts';
import { useSetToolPolicy, useTools } from '../api/queries/tools.ts';
import { Badge, ErrorBox, ListSkeleton, PageHeader, Panel, useToast } from '../components/ui.tsx';

/** Screen words of GW2-01-SPEC s4 (boards s-07, w-05 and np-07); the apostrophe is the typographic one of the design. */
export const TOOLS_WORDS = {
  title: 'Tools',
  sub: 'What is installed for your agents, and who may install more. You do not install anything yourself.',
  policyTitle: 'When an agent needs a tool',
  privateSpace: 'In the agents’ private space, not on your account',
  empty: 'Nothing yet. Tools are installed when a project needs them, inside the agents’ private space.',
  upToDate: 'Up to date',
  waiting: 'Waiting for you',
  installing: 'Installing',
  decide: 'Decide',
  tryAgain: 'Try again',
} as const;

const POLICIES: Array<{ id: ToolPolicy; label: string; hint: string; recommended?: boolean }> = [
  {
    id: 'trusted',
    label: 'Install from the trusted list, ask me for anything else',
    hint: 'The tools the starter stacks need, about 30, checked and pinned by Guildwise.',
    recommended: true,
  },
  { id: 'ask', label: 'Always ask me', hint: 'Each request comes to your Desk and watch.' },
  {
    id: 'never',
    label: 'Never install',
    hint: 'Agents work with what is there and tell you what is missing.',
  },
];

/** The plain name a failed row uses (np-07): the Playwright browser reads "browser for tests". */
const plainName = (t: ToolRow): string =>
  t.toolId === 'playwright-chromium' ? 'browser for tests' : t.label;

/**
 * The failed sentences of np-07; a checksum mismatch says nothing was installed. `devops`: the computer's DevOps
 * engineer by name, or "the DevOps engineer".
 */
export function failureWords(
  t: ToolRow,
  devops: string = DEVOPS_FALLBACK,
): { title: string; detail: string } | null {
  if (!t.failure) return null;
  if (t.failure.code === 'checksum_failed')
    return {
      title: `The ${t.label} download did not match its checksum.`,
      detail: `Nothing was installed. Try again; if it happens again, ask ${devops} to look.`,
    };
  if (t.failure.code === 'unsupported')
    return {
      title: `The ${plainName(t)} cannot be installed on this computer.`,
      detail: 'Nothing is broken; the other tools are installed.',
    };
  return {
    title: `The ${plainName(t)} did not download.`,
    detail:
      t.failure.percent !== undefined
        ? `The connection dropped at ${t.failure.percent}%. Nothing is broken; the other tools are installed.`
        : 'Nothing is broken; the other tools are installed.',
  };
}

function ToolLine({ tool, devops }: { tool: ToolRow; devops: string }) {
  const failed = tool.state === 'failed' ? failureWords(tool, devops) : null;
  return (
    <li
      className="flex items-start gap-3 py-2"
      data-testid={`tool-${tool.toolId}`}
      data-state={failed ? 'failed' : tool.state}
    >
      <Box className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{tool.label}</div>
        {failed ? (
          <div className="text-xs">
            <div>{failed.title}</div>
            <div className="text-muted">{failed.detail}</div>
          </div>
        ) : (
          <div className="text-xs text-muted">
            {tool.version}
            {tool.projects.length > 0 && ` · ${tool.projects.join(', ')}`}
          </div>
        )}
      </div>
      {tool.state === 'installed' && <Badge tone="success">{TOOLS_WORDS.upToDate}</Badge>}
      {tool.state === 'installing' && <Badge tone="info">{TOOLS_WORDS.installing}</Badge>}
      {failed && <Badge tone="danger">Did not install</Badge>}
    </li>
  );
}

/** Settings > Tools: the organization's tool policy, what is installed on each computer and the requests waiting. */
export function SettingsTools() {
  const q = useTools();
  const setPolicy = useSetToolPolicy();
  const toast = useToast();
  const devopsOn = useDevopsNames();
  const data = q.data;
  const nothing = data && data.computers.every((c) => c.tools.length === 0) && data.waiting.length === 0;

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4" data-testid="settings-tools">
      <PageHeader title={TOOLS_WORDS.title} sub={TOOLS_WORDS.sub} />
      {q.isPending && <ListSkeleton label="Loading tools" rows={2} />}
      {q.isError && <ErrorBox error={q.error} onRetry={() => q.refetch()} />}
      {data && (
        <>
          <Panel title={TOOLS_WORDS.policyTitle}>
            <div role="radiogroup" aria-label={TOOLS_WORDS.policyTitle} className="flex flex-col gap-3">
              {POLICIES.map((p) => (
                <label key={p.id} className="flex items-start gap-3 text-sm">
                  <input
                    type="radio"
                    name="tool-policy"
                    className="mt-1"
                    checked={data.policy === p.id}
                    disabled={!data.canChange || setPolicy.isPending}
                    onChange={() =>
                      setPolicy.mutate(p.id, { onError: () => toast.error('The tool policy was not saved.') })
                    }
                  />
                  <span>
                    <span className="font-medium">{p.label}</span>
                    {p.recommended && (
                      <span className="ml-2 align-middle">
                        <Badge tone="info">Recommended</Badge>
                      </span>
                    )}
                    <span className="block text-xs text-muted">{p.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </Panel>

          {data.waiting.length > 0 && (
            <Panel title={TOOLS_WORDS.waiting}>
              <ul className="divide-y divide-border" data-testid="tools-waiting">
                {data.waiting.map((w) => (
                  <li key={w.deskItemId} className="flex items-center gap-3 py-2" data-state="waiting">
                    <Box className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 text-sm">{w.title}</span>
                    <Badge tone="warning">{TOOLS_WORDS.waiting}</Badge>
                    <Link className="text-sm underline" to={`/desk#desk-item-${w.deskItemId}`}>
                      {TOOLS_WORDS.decide}
                    </Link>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          {data.computers.map((c) => (
            <Panel key={c.workstationId} title={`Installed on ${c.name}`}>
              <p className="mb-1 text-xs text-muted">{TOOLS_WORDS.privateSpace}</p>
              {c.tools.length > 0 && (
                <ul className="divide-y divide-border">
                  {c.tools.map((t) => (
                    <ToolLine
                      key={`${t.toolId}@${t.version}`}
                      tool={t}
                      devops={devopsNameOr(devopsOn(c.workstationId))}
                    />
                  ))}
                </ul>
              )}
            </Panel>
          ))}

          {nothing && (
            <p className="text-sm text-muted" data-testid="tools-empty">
              {TOOLS_WORDS.empty}
            </p>
          )}
        </>
      )}
    </div>
  );
}
