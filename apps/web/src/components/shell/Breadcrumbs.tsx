import { ORG_TERMS, type OrgTerms, type ProjectDto, parseCardRef, withCeoName } from '@aom/shared';
import { ChevronRight } from 'lucide-react';
import { Fragment } from 'react';
import { Link, matchPath, useLocation } from 'react-router';
import { RELEASES_PATH } from '../../lib/paths.ts';
import { useOrgTerms } from '../../lib/terms.ts';
import { useConfiguredCeoName } from '../ceo/useCeoName.ts';

interface Crumb {
  label: string;
  to?: string;
}

/** Crumbs for a route. Group names are plain text; the last crumb is the current page. */
export function crumbsFor(
  pathname: string,
  search: string,
  projects: ProjectDto[],
  card?: { ref: string; projectId: string },
  terms: OrgTerms = ORG_TERMS.dev,
  ceoName = '',
): Crumb[] {
  const ceoChat = ceoName ? `Chat with ${ceoName}` : 'CEO chat';
  const name = (k?: string) => projects.find((p) => p.key === k)?.name ?? k ?? '';
  const table: Array<[string, (p: Record<string, string | undefined>) => Crumb[]]> = [
    ['/p/:key', (p) => [{ label: 'Projects', to: '/projects' }, { label: name(p.key) }]],
    [
      '/p/:key/stack',
      (p) => [
        { label: 'Projects', to: '/projects' },
        { label: name(p.key), to: `/p/${p.key}` },
        { label: 'Stack and tools' },
      ],
    ],
    [
      '/p/:key/where-it-runs',
      (p) => [
        { label: 'Projects', to: '/projects' },
        { label: name(p.key), to: `/p/${p.key}` },
        { label: 'Where it runs' },
      ],
    ],
    ['/p/:key/board', (p) => [{ label: name(p.key) }, { label: 'Board' }]],
    ['/p/:key/archive', (p) => [{ label: name(p.key), to: `/p/${p.key}/board` }, { label: 'Archive' }]],
    ['/p/:key/feed', (p) => [{ label: name(p.key), to: `/p/${p.key}/board` }, { label: 'Feed' }]],
    [
      '/p/:key/environments',
      (p) => [
        { label: 'Projects', to: '/projects' },
        { label: name(p.key), to: `/p/${p.key}/board` },
        { label: 'Environments' },
      ],
    ],
    [
      '/p/:key/phases/:number',
      (p) => [{ label: name(p.key), to: `/p/${p.key}/board` }, { label: `Phase ${p.number}` }],
    ],
    [
      '/cards/new',
      () => {
        const k = new URLSearchParams(search).get('project') ?? undefined;
        return [...(k ? [{ label: name(k), to: `/p/${k}/board` }] : []), { label: 'New card' }];
      },
    ],
    [
      '/cards/:ref',
      (p) => {
        const param = p.ref ?? '';
        // The URL carries a card id (board tiles) or a ref (WEB-12): never cut a project key out of an id.
        const key =
          (card && projects.find((x) => x.id === card.projectId)?.key) ??
          (card ? parseCardRef(card.ref)?.projectKey : parseCardRef(param)?.projectKey);
        const label = card?.ref ?? param;
        return [key ? { label: name(key), to: `/p/${key}/board` } : { label: 'Home', to: '/' }, { label }];
      },
    ],
    ['/projects', () => [{ label: 'Projects' }]],
    [
      '/projects/:id/settings',
      (p) => [
        { label: 'Projects', to: '/projects' },
        { label: projects.find((x) => x.id === p.id)?.key ?? 'Project' },
        { label: 'Settings' },
      ],
    ],
    ['/team', () => [{ label: 'Team' }]],
    ['/agents', () => [{ label: 'Team' }]],
    ['/hr', () => [{ label: 'Team' }]],
    ['/org/ceo', () => [{ label: 'Organization' }, { label: ceoName || 'CEO' }]],
    ['/org', () => [{ label: 'Organization' }, { label: 'Roles & workflows' }]],
    [
      '/org/workflows/:draftId',
      () => [
        { label: 'Organization' },
        { label: 'Roles & workflows', to: '/org?tab=workflows' },
        { label: 'Workflow builder' },
      ],
    ],
    [
      '/settings/computers/:id/integrations',
      () => [
        { label: 'Settings', to: '/settings' },
        { label: 'Computers', to: '/settings/computers' },
        { label: 'Integrations' },
      ],
    ],
    [
      '/settings/computers/:id/approvals',
      () => [
        { label: 'Settings', to: '/settings' },
        { label: 'Computers', to: '/settings/computers' },
        { label: 'Approvals' },
      ],
    ],
    [
      '/settings/computers/:id/devops-log',
      () => [
        { label: 'Settings', to: '/settings' },
        { label: 'Computers', to: '/settings/computers' },
        { label: 'DevOps log' },
      ],
    ],
    ['/integrations', () => [{ label: 'Organization' }, { label: 'Integrations' }]],
    [RELEASES_PATH, () => [{ label: 'Organization' }, { label: 'Releases' }]],
    ['/metrics', () => [{ label: 'Organization' }, { label: 'Metrics' }]],
    ['/ledger', () => [{ label: 'Knowledge' }, { label: terms.ledger }]],
    ['/interests', () => [{ label: 'Knowledge' }, { label: 'Interests' }]],
    ['/settings/vaults', () => [{ label: 'Knowledge' }, { label: terms.vaultsPage }]],
    ['/settings/tools', () => [{ label: 'Settings', to: '/settings' }, { label: 'Tools' }]],
    ['/settings', () => [{ label: 'Settings' }]],
    ['/help/contact', () => [{ label: 'Help', to: '/help' }, { label: 'Contact us' }]],
    [
      '/help/requests/:id',
      () => [
        { label: 'Help', to: '/help' },
        { label: 'My requests', to: '/help/requests' },
        { label: 'Request' },
      ],
    ],
    ['/help/requests', () => [{ label: 'Help', to: '/help' }, { label: 'My requests' }]],
    ['/help', () => [{ label: 'Help' }]],
    ['/intake/:id', () => [{ label: 'Intake', to: '/intake' }, { label: 'Conversation' }]],
    ['/intake', () => [{ label: 'Work' }, { label: 'Intake' }]],
    ['/ceo-chat', () => [{ label: 'Desk', to: '/desk' }, { label: ceoChat }]],
    ['/ceo-chat/:threadId', () => [{ label: 'Desk', to: '/desk' }, { label: ceoChat }]],
    ['/chat/:threadId', () => [{ label: 'Desk', to: '/desk' }, { label: 'Chat' }]],
    ['/desk', () => [{ label: 'Desk' }]],
    ['/automations', () => [{ label: 'Work' }, { label: 'Automations' }]],
    ['/settings/org', () => [{ label: 'Settings', to: '/settings' }, { label: 'Organization' }]],
    ['/settings/computers', () => [{ label: 'Settings', to: '/settings' }, { label: 'Computers' }]],
    ['/settings/ai', () => [{ label: 'Settings', to: '/settings' }, { label: 'AI accounts' }]],
    ['/settings/code', () => [{ label: 'Settings', to: '/settings' }, { label: 'Code hosting' }]],
    ['/settings/devices', () => [{ label: 'Settings', to: '/settings' }, { label: 'Phones and watches' }]],
    ['/settings/ada', () => [{ label: 'Settings', to: '/settings' }, { label: withCeoName('Ada', ceoName) }]],
    ['/settings/account', () => [{ label: 'Settings', to: '/settings' }, { label: 'Your account' }]],
    ['/settings/more', () => [{ label: 'Settings', to: '/settings' }, { label: 'More pages' }]],
  ];
  for (const [pattern, build] of table) {
    const m = matchPath(pattern, pathname);
    if (m) return build(m.params);
  }
  return [];
}

export function Breadcrumbs({
  projects,
  card,
}: {
  projects: ProjectDto[];
  card?: { ref: string; projectId: string };
}) {
  const { pathname, search } = useLocation();
  const t = useOrgTerms();
  const ceoName = useConfiguredCeoName() ?? '';
  const crumbs = crumbsFor(pathname, search, projects, card, t, ceoName);
  if (crumbs.length === 0) return <div />;
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex items-center gap-1 text-sm text-muted">
        {crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return (
            <Fragment key={`${c.to ?? '-'}|${c.label}`}>
              {i > 0 && <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-subtle" />}
              <li className="min-w-0">
                {c.to && !last ? (
                  <Link
                    to={c.to}
                    className="block max-w-[12rem] truncate rounded hover:text-fg hover:underline"
                  >
                    {c.label}
                  </Link>
                ) : (
                  <span
                    aria-current={last ? 'page' : undefined}
                    className={`block max-w-[16rem] truncate ${last ? 'font-medium text-fg' : ''}`}
                  >
                    {c.label}
                  </span>
                )}
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
