import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  invitationCount,
  latestInviteToken,
  type MailpitMessage,
  NEW_WORKSTATION_SUBJECT,
} from './helpers/mailpit.ts';

const ORIGIN = 'http://aom.test';

interface StoredMail extends MailpitMessage {
  Text: string;
}

/** An in-memory Mailpit: `fetch` serves the search and message endpoints from `mailbox`. */
function fakeMailpit() {
  const mailbox: StoredMail[] = [];
  const fetchedIds: string[] = [];
  let searches = 0;
  const waiters: Array<{ at: number; resolve: () => void }> = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/search?')) {
      searches++;
      for (const w of waiters.filter((x) => x.at <= searches)) w.resolve();
      // Mailpit lists the newest mail first
      const messages = [...mailbox].reverse().map(({ Text: _text, ...m }) => m);
      return new Response(JSON.stringify({ messages }));
    }
    const id = url.split('/message/')[1];
    if (id !== undefined) {
      fetchedIds.push(id);
      const mail = mailbox.find((m) => m.ID === id);
      return new Response(JSON.stringify({ Text: mail?.Text ?? '' }));
    }
    return new Response('not found', { status: 404 });
  });
  return {
    mailbox,
    fetchedIds,
    /** Resolves once the helper has searched the mailbox `n` times in all. */
    searchNumber: (n: number) =>
      new Promise<void>((resolve) => {
        if (searches >= n) resolve();
        else waiters.push({ at: n, resolve });
      }),
  };
}

const mail = (id: string, to: string, created: string, subject: string, text: string): StoredMail => ({
  ID: id,
  Subject: subject,
  To: [{ Address: to }],
  Created: created,
  Text: text,
});
const invitation = (id: string, to: string, created: string, token: string) =>
  mail(id, to, created, 'You are invited', `Join us: ${ORIGIN}/invite/${token}`);
const notice = (id: string, to: string, created: string) =>
  mail(id, to, created, NEW_WORKSTATION_SUBJECT, 'A new computer was added to your account.');

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('latestInviteToken', () => {
  it('does not count new-computer notices and waits for the second invitation', async () => {
    const addr = 'waits@example.test';
    const box = fakeMailpit();
    box.mailbox.push(
      invitation('inv-1', addr, '2026-12-30T10:00:01Z', 'tok-1'),
      notice('note-1', addr, '2026-12-30T10:00:02Z'),
      notice('note-2', addr, '2026-12-30T10:00:03Z'),
    );

    const p = latestInviteToken(addr, ORIGIN, 2);
    const state = await Promise.race([p.then(() => 'returned'), box.searchNumber(3).then(() => 'waiting')]);
    expect(state).toBe('waiting');

    box.mailbox.push(invitation('inv-2', addr, '2026-12-30T10:00:04Z', 'tok-2'));
    expect(await p).toBe('tok-2');
    expect(box.fetchedIds).not.toContain('note-1');
    expect(box.fetchedIds).not.toContain('note-2');
    expect(box.fetchedIds).not.toContain('inv-1');
  });

  it('with the default count, waits while only notices are present', async () => {
    const addr = 'only-notices@example.test';
    const box = fakeMailpit();
    box.mailbox.push(
      notice('note-1', addr, '2026-12-30T10:00:01Z'),
      notice('note-2', addr, '2026-12-30T10:00:02Z'),
    );

    const p = latestInviteToken(addr, ORIGIN);
    const state = await Promise.race([p.then(() => 'returned'), box.searchNumber(3).then(() => 'waiting')]);
    expect(state).toBe('waiting');

    box.mailbox.push(invitation('inv-1', addr, '2026-12-30T10:00:03Z', 'tok-1'));
    expect(await p).toBe('tok-1');
    expect(box.fetchedIds).toEqual(['inv-1']);
  });

  it('picks the newest invitation by time, also when Mailpit trims trailing zeros', async () => {
    const addr = 'by-time@example.test';
    const box = fakeMailpit();
    // '.5Z' is 500 ms and older than '.51Z' (510 ms), but sorts after it as a string
    box.mailbox.push(
      invitation('inv-new', addr, '2026-12-30T10:00:01.51Z', 'tok-new'),
      invitation('inv-old', addr, '2026-12-30T10:00:01.5Z', 'tok-old'),
    );
    expect(await latestInviteToken(addr, ORIGIN, 2)).toBe('tok-new');
  });

  it('only reads mails to the given address', async () => {
    const addr = 'mine@example.test';
    const box = fakeMailpit();
    box.mailbox.push(
      invitation('inv-mine', addr, '2026-12-30T10:00:01Z', 'tok-mine'),
      invitation('inv-other', 'other@example.test', '2026-12-30T10:00:02Z', 'tok-other'),
    );
    expect(await latestInviteToken(addr, ORIGIN)).toBe('tok-mine');
  });
});

describe('invitationCount', () => {
  it('counts invitations only, never new-computer notices', async () => {
    const addr = 'count@example.test';
    const box = fakeMailpit();
    expect(await invitationCount(addr)).toBe(0);
    box.mailbox.push(
      invitation('inv-1', addr, '2026-12-30T10:00:01Z', 'tok-1'),
      notice('note-1', addr, '2026-12-30T10:00:02Z'),
      notice('note-2', addr, '2026-12-30T10:00:03Z'),
    );
    expect(await invitationCount(addr)).toBe(1);
    box.mailbox.push(invitation('inv-2', addr, '2026-12-30T10:00:04Z', 'tok-2'));
    expect(await invitationCount(addr)).toBe(2);
    box.mailbox.push(notice('note-3', addr, '2026-12-30T10:00:05Z'));
    expect(await invitationCount(addr)).toBe(2);
  });
});
