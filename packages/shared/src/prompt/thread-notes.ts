import { DEFAULT_CEO_NAME, withCeoName } from '../ceo/ceo-name.ts';
import { oneLineText, renderOrgText, renderUntrusted } from './untrusted.ts';

/** The command that prints the whole card thread, read live from the server. */
export const THREAD_READ_COMMAND = 'aom thread read';
export const SEE_THREAD_READ = `Run \`${THREAD_READ_COMMAND}\` to read all of it.`;

/** One line saying the thread holds more than is shown, or null when everything is shown. */
export function threadMoreLine(total: number, shown: number): string | null {
  return total > shown
    ? `The card thread holds ${total} messages; ${shown} are shown here. ${SEE_THREAD_READ}`
    : null;
}

/** A thread message as the prompt and `aom thread read` print it (outside text in an untrusted block). */
export interface ThreadMessageView {
  authorName: string;
  kind: string;
  body: string;
  at: string;
  untrusted?: boolean | undefined;
  untrustedSource?: 'email' | 'api_key' | undefined;
}

export function renderThreadMessage(m: ThreadMessageView): string {
  if (m.untrusted)
    return `- ${m.authorName} (${m.kind}, ${m.at}):\n${renderUntrusted(
      m.untrustedSource === 'api_key'
        ? `API key comment by ${oneLineText(m.authorName, 80)}`
        : m.untrustedSource === 'email'
          ? `E-mail reply from ${m.authorName}`
          : `Outside message from ${oneLineText(m.authorName, 80)}`,
      m.body,
    )}`;
  return `- ${oneLineText(m.authorName, 80)} (${m.kind}, ${m.at}):\n${renderOrgText(`Message from ${oneLineText(m.authorName, 80)}`, m.body)}`;
}

export interface OwnerNoteView {
  authorName: string;
  role: 'owner' | 'ada';
  body: string;
  at: string;
  cut?: boolean | undefined;
}

/** The body of the "Notes from the owner and Ada" section. */
export function renderOwnerNotes(
  notes: OwnerNoteView[],
  omitted: number,
  /** The CEO's name in the fixed words only (never in a note's author or body). */
  ceoName: string = DEFAULT_CEO_NAME,
): string {
  const lines = [
    withCeoName(
      'These notes from the owner and Ada were posted since this stage last ran. Read and follow them.',
      ceoName,
    ),
  ];
  if (omitted > 0)
    lines.push(`${omitted} older note${omitted === 1 ? ' is' : 's are'} left out here. ${SEE_THREAD_READ}`);
  for (const n of notes) {
    const name = oneLineText(n.authorName, 80);
    lines.push(
      `- ${name} (${n.role === 'ada' ? ceoName : 'owner'}, ${n.at}):\n${renderOrgText(`Note from ${name}`, n.body)}`,
    );
    if (n.cut) lines.push(`[This note is cut at the note size limit. ${SEE_THREAD_READ}]`);
  }
  return lines.join('\n');
}
