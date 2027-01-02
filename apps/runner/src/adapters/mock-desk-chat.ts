/**
 * The owner's Desk in the mock CEO's chat, scripted with no model: "what needs me?" lists the waiting items; an answer
 * like `1 yes, 2 no, 3 send back: tighten AC3, GWP-130 finish anyway` decides each named item through the real
 * `aom ceo desk ...` verbs and reads back one line per item; unclear answers get one clarifying question, and an item
 * that stays unclear after that question is left waiting.
 */

export type AomRun = (args: string[]) => { code: number; out: string; err: string };

/** One item the owner answered: the item (list number or card ref), the choice they said, a note, and their words. */
export interface DeskAnswer {
  item: string;
  choice: string;
  note?: string;
  words: string;
}

export const asksWhatNeedsMe = (message: string): boolean =>
  /what needs me|what(?:'s| is) waiting/i.test(message);

const SEGMENT = /^\s*(?:#?(\d{1,2})|([A-Z][A-Z0-9]*-\d+))(?=[\s:.)]|$)[\s:.)]*(.*)$/s;

/**
 * The answers in one owner message: split on commas, semicolons and new lines; a part that starts with a list number or
 * a card ref answers that item. The words of each answer are the part as the owner wrote it.
 */
export function deskAnswers(message: string): DeskAnswer[] {
  const answers: DeskAnswer[] = [];
  for (const raw of message.split(/[,;\n]/)) {
    const words = raw.trim();
    const m = SEGMENT.exec(words);
    if (!m) continue;
    const rest = (m[3] ?? '').trim().replace(/[.!]+$/, '');
    const colon = rest.indexOf(':');
    const choice = (colon >= 0 ? rest.slice(0, colon) : rest).trim();
    const note = colon >= 0 ? rest.slice(colon + 1).trim() : '';
    const yesNo = /^(yes|no)\b/i.exec(choice)?.[1];
    answers.push({
      item: (m[1] ?? m[2]) as string,
      choice: yesNo ? yesNo.toLowerCase() : choice,
      ...(note ? { note } : {}),
      words,
    });
  }
  return answers;
}

interface DecideReply {
  status?: string;
  line?: string;
}

const parse = (out: string): DecideReply => {
  try {
    return JSON.parse(out) as DecideReply;
  } catch {
    return {};
  }
};

const failure = (r: { out: string; err: string }): string => (r.err || r.out).trim();

/** One owner turn on the Desk: the lines the mock CEO says, or null when the message is not about the Desk. */
export function deskChatTurn(message: string, run: AomRun): string[] | null {
  if (asksWhatNeedsMe(message)) {
    const r = run(['ceo', 'desk', 'waiting']);
    return [r.code === 0 ? r.out.trim() : `I could not read the Desk: ${failure(r)}`];
  }
  const answers = deskAnswers(message);
  if (!answers.length) return null;
  const said: string[] = [];
  const unclear: DeskAnswer[] = [];
  for (const a of answers) {
    if (!a.choice) {
      unclear.push(a);
      continue;
    }
    const r = run([
      'ceo',
      'desk',
      'decide',
      '--item',
      a.item,
      '--choice',
      a.choice,
      '--words',
      a.words,
      ...(a.note ? ['--note', a.note] : []),
      '--json',
    ]);
    const reply = parse(r.out);
    if (reply.status === 'unclear') unclear.push(a);
    else if (reply.line) said.push(reply.line);
    else said.push(`I could not carry out "${a.words}": ${failure(r)}`);
  }
  if (unclear.length) {
    const items = unclear.flatMap((a) => ['--item', a.item]);
    const refs = unclear.map((a) => a.item).join(', ');
    const q = run([
      'ceo',
      'desk',
      'clarify',
      ...items,
      '--question',
      `What do you want for ${refs}?`,
      '--option',
      'yes',
      '--option',
      'no',
      '--option',
      'leave it waiting',
    ]);
    if (q.code === 0) said.push(q.out.trim());
    else if (/already_asked/.test(failure(q)))
      // Asked once already: the items stay waiting and the read-back says so.
      for (const a of unclear) {
        const l = run(['ceo', 'desk', 'leave', '--item', a.item, '--why', 'unclear', '--json']);
        said.push(parse(l.out).line ?? `I could not leave ${a.item} waiting: ${failure(l)}`);
      }
    else said.push(`I could not ask about ${refs}: ${failure(q)}`);
  }
  return said;
}
