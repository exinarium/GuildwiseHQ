import type { InstanceMessage } from '../../api/queries/journeys.ts';
import { Badge } from '../ui.tsx';

const fmt = (s: string | null) => (s ? new Date(s).toLocaleString() : '—');

/** What became of a message, in a few words, with the tone of its badge. */
const STATUS: Record<string, { label: string; tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }> =
  {
    review: { label: 'Waiting for review', tone: 'warning' },
    queued: { label: 'Queued', tone: 'info' },
    held: { label: 'Held by a limit', tone: 'warning' },
    sending: { label: 'Sending', tone: 'info' },
    accepted: { label: 'Sent, accepted by the mail server', tone: 'success' },
    refused: { label: 'Refused by the mail server', tone: 'danger' },
    unknown: { label: 'Unknown whether it went out', tone: 'warning' },
    failed: { label: 'Not sent', tone: 'danger' },
    stopped: { label: 'Stopped, not sent', tone: 'neutral' },
  };

const HOLD: Record<string, string> = {
  journey_hour: 'the hourly limit of this journey',
  org_day: 'the daily limit of the organization',
  server_hour: 'the hourly limit of this server',
};

const FAIL: Record<string, string> = {
  no_address: 'the run has no e-mail address from the form',
  missing_answer: 'an answer the message uses is missing',
  mail_not_configured: 'outbound mail is not set up on this server',
  no_reply_address: 'the organization has no confirmed reply address',
  run_limit: 'the run reached the most messages it may send',
};

/** The message line of a Send a message step in the run history; the address is only ever the masked one. */
export function InstanceMessageLine({ message: m }: { message: InstanceMessage }) {
  const s = STATUS[m.status] ?? { label: m.status, tone: 'neutral' as const };
  const details = [
    m.mode === 'review' ? 'Review first' : 'Automatic',
    m.maskedTo ? `to ${m.maskedTo}` : null,
    m.approvedBy ? `approved by ${m.approvedBy}${m.approvedAt ? ` on ${fmt(m.approvedAt)}` : ''}` : null,
    m.stoppedBy ? `stopped by ${m.stoppedBy}` : null,
    m.smtpCode != null ? `mail server code ${m.smtpCode}${m.smtpStatus ? ` (${m.smtpStatus})` : ''}` : null,
    m.at ? fmt(m.at) : null,
  ].filter(Boolean);
  return (
    <div className="mt-2 rounded-control bg-surface-2 p-2 text-sm" data-testid="journey-history-message">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">Message</span>
        <Badge tone={s.tone} data-testid="journey-history-message-status">
          {s.label}
        </Badge>
      </div>
      <p className="mt-1 text-xs text-muted">{details.join(' · ')}</p>
      {m.status === 'held' && m.holdReason && (
        <p className="mt-1 text-xs text-muted">Held by {HOLD[m.holdReason] ?? m.holdReason}.</p>
      )}
      {m.status === 'failed' && m.failReason && (
        <p className="mt-1 text-xs text-muted">Not sent because {FAIL[m.failReason] ?? m.failReason}.</p>
      )}
    </div>
  );
}
