import type { SubmissionOpeningDto } from '@aom/shared';
import { useSubmissionOpenings } from '../../api/queries/journeys.ts';

const ACTION_WORDS: Record<SubmissionOpeningDto['action'], string> = {
  list: 'looked at the form',
  view: 'viewed a file',
  download: 'downloaded a file',
  agent_copy: 'was given a copy',
};

/** One line of the "Opened" list: who, what, when, and how it went. Ids and labels only. */
export function openingText(o: SubmissionOpeningDto): string {
  const who = o.actorKind === 'agent' ? 'An agent' : (o.actorName ?? 'A member');
  const what = ACTION_WORDS[o.action];
  const field = o.fieldId ? ` (${o.fieldId})` : '';
  const how =
    o.outcome === 'ok' ? '' : o.outcome === 'refused' ? ': refused' : `: ${o.outcome.replace(/_/g, ' ')}`;
  return `${who} ${what}${field}${how}`;
}

/** Who opened the form submission that started this run (project owners see it; for others it shows nothing). */
export function SubmissionOpenings({ instanceId }: { instanceId: string }) {
  const q = useSubmissionOpenings(instanceId);
  const list = q.data?.openings ?? [];
  if (list.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 text-sm" data-testid="submission-openings">
      {list.map((o) => (
        <li key={`${o.at}-${o.actorId}-${o.action}-${o.fileId ?? ''}`}>
          <span className="text-subtle">{new Date(o.at).toLocaleString()}</span> {openingText(o)}
        </li>
      ))}
    </ul>
  );
}
