import { BACKLOG_STATUS_LABEL, type CardDto } from '@aom/shared';
import { Link } from 'react-router';
import { Badge, Panel } from './ui.tsx';

/** The backlog items this card closes: they drop when it finishes (and stay open when it is cancelled). */
export function BacklogItemsPanel({ card }: { card: CardDto }) {
  const items = card.backlogItems ?? [];
  if (items.length === 0) return null;
  const projectKey = card.ref.replace(/-\d+$/, '');
  return (
    <Panel title="Backlog items" data-testid="backlog-items-panel">
      <p className="mb-2 text-sm text-muted">These drop from the backlog when this card finishes.</p>
      <ul className="flex flex-col gap-1 text-sm">
        {items.map((i) => (
          <li key={i.id} data-testid="card-backlog-item" className="flex flex-wrap items-center gap-2">
            <Badge tone={i.status === 'done' ? 'success' : 'neutral'}>{BACKLOG_STATUS_LABEL[i.status]}</Badge>
            <Link to={`/p/${projectKey}/backlog`} className="text-brand-text hover:underline">
              {i.title}
            </Link>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
