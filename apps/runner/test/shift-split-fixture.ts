import { firstMessage, type ShiftNote } from '@aom/shared';
import { expect } from 'vitest';

/**
 * A shift split the way the supervisor splits it: the fixed instruction block (the same for every agent of the role)
 * and the per-shift notes that open the first user message. The adapter tests use it to show that every runtime still
 * gets all of it, with the fixed text first.
 */
export const SPLIT_INSTRUCTIONS =
  '# Role instructions\n\nYou are a software builder.\n\n# Core rules\n\n- Never push.\n\n# How to report\n\nRun exactly one terminal command.\n';

export const SPLIT_NOTES: ShiftNote[] = [
  { key: 'identity', text: '# Who you are\n\nYou are Ada Quill, a senior Builder.' },
  { key: 'time_limit', text: 'This shift may run for at most 45 minutes.' },
  {
    key: 'base_commit',
    text: '## Base commit\nYour branch is based on `0123456789abcdef0123456789abcdef01234567`.',
  },
  { key: 'folders', text: '# Folders you can read\n- Working directory: /work/ABC-7' },
  { key: 'attachments', text: '# Attachments of this card\n- /tmp/att/screen.png' },
];

export const SPLIT_CARD_PROMPT = 'Work card ABC-7 now';

export const SPLIT_FIRST_MESSAGE = firstMessage(SPLIT_NOTES, SPLIT_CARD_PROMPT);

/** Every per-shift value: each is in the first message and none is in the instruction block. */
export const SPLIT_VALUES = [
  'Ada Quill',
  '45 minutes',
  '0123456789abcdef0123456789abcdef01234567',
  '/work/ABC-7',
  '/tmp/att/screen.png',
];

/** Checks one runtime's delivery: the instruction text it was given and the first message it sent. */
export function expectSplitDelivered(instructions: string, stdin: string): void {
  // the fixed block is delivered in full, and carries no per-shift value
  expect(instructions).toContain(SPLIT_INSTRUCTIONS.trim());
  for (const v of SPLIT_VALUES) expect(instructions).not.toContain(v);
  // the first message carries every note in full, the fixed part first (# This shift), then the card prompt
  expect(stdin).toBe(SPLIT_FIRST_MESSAGE);
  expect(stdin.startsWith('# This shift\n')).toBe(true);
  for (const n of SPLIT_NOTES) expect(stdin).toContain(n.text);
  expect(stdin.indexOf(SPLIT_CARD_PROMPT) > stdin.indexOf(SPLIT_NOTES[0]?.text as string)).toBe(true);
}
