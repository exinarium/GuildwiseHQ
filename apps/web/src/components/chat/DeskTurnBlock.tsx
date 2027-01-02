import type { DeskTurnData } from '@aom/shared';
import { Link } from 'react-router';

/**
 * What Ada did on the owner's Desk in this turn: one read-back line per item with a link to it, and the one question she
 * asked about an unclear answer with its options. Render only: the owner answers in the chat.
 */
export function DeskTurnBlock({ desk }: { desk: DeskTurnData }) {
  return (
    <div
      data-testid="desk-turn"
      className="flex flex-col gap-1 rounded-md border border-border px-3 py-2 text-sm"
    >
      {desk.lines.map((l) => (
        <div
          key={`${l.itemId ?? l.ref ?? ''}:${l.outcome}:${l.line}`}
          data-testid="desk-readback"
          data-outcome={l.outcome}
          className="flex flex-wrap items-baseline gap-x-2"
        >
          <span>{l.line}</span>
          {l.link && (
            <Link to={l.link} className="text-xs text-brand-text underline underline-offset-2">
              Open on the Desk
            </Link>
          )}
        </div>
      ))}
      {desk.ask.map((a) => (
        <div key={`ask:${a.question}`} data-testid="desk-clarify" className="flex flex-col gap-0.5">
          <span className="font-medium">{a.question}</span>
          <ul className="list-disc pl-5">
            {a.options.map((o) => (
              <li key={o}>{o}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
