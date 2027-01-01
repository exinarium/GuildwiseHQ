/**
 * APP-21: the admin-only mark (design 3.3), the Guildwise app's side. The same rules are in the admin tool. It runs at the
 * start of every command and again right before every kill and every reset (the broker checks it a further time).
 */

import { closeSync, constants, openSync, readSync } from 'node:fs';
import { isRunnerUserName, slotPaths } from './names.ts';
import type { AppleSystem } from './system.ts';

export interface Mark {
  v: 1;
  slot: number;
  buildUser: string;
  uid: number;
  gid: number;
  userGeneratedUid: string;
  groupGeneratedUid: string;
  home: string;
  runnerUser: string;
  runnerUid: number;
  createdAt: string;
  madeBy: string;
}

export const MARK_KEYS = [
  'v',
  'slot',
  'buildUser',
  'uid',
  'gid',
  'userGeneratedUid',
  'groupGeneratedUid',
  'home',
  'runnerUser',
  'runnerUid',
  'createdAt',
  'madeBy',
] as const;
const MARK_MAX = 4096;

export type MarkResult = { ok: true; mark: Mark } | { ok: false; reason: string };

/** `readFile`: how the mark text is read (tests map the system paths into a temp folder). */
export function markCheck(
  sys: AppleSystem,
  slot: number,
  readFile: (abs: string) => string = readNoFollow,
): MarkResult {
  const p = slotPaths(slot);
  const fail = (reason: string): MarkResult => ({ ok: false, reason });
  for (const dir of ['/', '/Library', '/Library/GuildwiseApple', '/Library/GuildwiseApple/people', p.dir]) {
    const st = sys.lstat(dir);
    if (!st) return fail(`there is no mark for this person (${dir} is missing)`);
    if (!st.isDir || st.isLink || st.uid !== 0 || st.mode & 0o022)
      return fail(`${dir} is not a folder only an administrator can change`);
  }
  const st = sys.lstat(p.mark);
  if (!st) return fail('there is no mark for this person');
  if (st.isLink || !st.isFile) return fail('the mark is not a plain file');
  if (st.uid !== 0) return fail('the mark is not owned by an administrator');
  if (st.mode & 0o022) return fail('the mark can be changed by others than an administrator');
  if (st.size > MARK_MAX) return fail('the mark is too large');
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(readFile(p.mark));
  } catch {
    return fail('the mark cannot be read');
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return fail('the mark is not valid');
  if (Object.keys(m).sort().join(',') !== [...MARK_KEYS].sort().join(','))
    return fail('the mark has other settings than expected');
  if (m.v !== 1 || m.slot !== slot) return fail('the mark is for another person or version');
  if (m.buildUser !== p.buildUser) return fail(`the mark names ${String(m.buildUser)}, not ${p.buildUser}`);
  if (m.home !== p.home) return fail('the mark names another home folder');
  if (typeof m.runnerUser !== 'string' || !isRunnerUserName(m.runnerUser))
    return fail('the mark names an unexpected user of the Guildwise app');
  for (const k of ['uid', 'gid', 'runnerUid'] as const)
    if (!Number.isInteger(m[k]) || (m[k] as number) <= 0) return fail(`the mark has no valid ${k}`);
  const mark = m as unknown as Mark;
  const u = sys.user(p.buildUser);
  if (!u) return fail(`the user ${p.buildUser} does not exist`);
  if (u.uid !== mark.uid)
    return fail(`the user ${p.buildUser} has user id ${u.uid}, the mark says ${mark.uid}`);
  if (u.gid !== mark.gid)
    return fail(`the user ${p.buildUser} has group id ${u.gid}, the mark says ${mark.gid}`);
  if (u.generatedUid !== mark.userGeneratedUid)
    return fail(`the user ${p.buildUser} is not the one setup made (another GeneratedUID)`);
  if (u.home !== mark.home) return fail(`the user ${p.buildUser} has another home folder than the mark`);
  const g = sys.group(p.buildUser);
  if (!g || g.gid !== mark.gid || g.generatedUid !== mark.groupGeneratedUid)
    return fail(`the group ${p.buildUser} is not the one setup made`);
  if (sys.isMember(p.buildUser, 'admin')) return fail(`the user ${p.buildUser} is an administrator`);
  if (sys.isMember(p.buildUser, '_developer')) return fail(`the user ${p.buildUser} is in _developer`);
  return { ok: true, mark };
}

function readNoFollow(abs: string): string {
  const fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.alloc(MARK_MAX + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > MARK_MAX) throw new Error('too large');
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}
