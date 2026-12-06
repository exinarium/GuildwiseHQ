import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSessionDir } from '../src/adapters/claude-session-settings.ts';
import { leaseSkills, releaseSkills, SKILLS_MANIFEST, skillHash } from '../src/capabilities/live-skills.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const skill = (name: string, body = 'body') => ({
  name,
  files: { 'SKILL.md': `---\nname: ${name}\ndescription: d\n---\n${body}\n`, 'references/r.md': 'ref' },
});

function setup() {
  const home = join(tmp(), 'home');
  mkdirSync(home, { recursive: true });
  const destRoot = join(home, 'skills');
  const sessionsRoot = join(home, 'aom-sessions');
  const warnings: string[] = [];
  const lease = (id: string, skills: ReturnType<typeof skill>[], ownDir?: string) => {
    const own = ownDir ? undefined : openSessionDir(sessionsRoot, id);
    const l = leaseSkills({
      destRoot,
      trustedRoot: home,
      sessionsRoot,
      ownDir: ownDir ?? (own?.dir as string),
      skills,
      warn: (m) => warnings.push(m),
    });
    return {
      ...l,
      own,
      end() {
        own?.remove();
        l.release();
      },
    };
  };
  const names = () => (existsSync(destRoot) ? readdirSync(destRoot).sort() : []);
  const text = (name: string) => readFileSync(join(destRoot, name, 'SKILL.md'), 'utf8');
  return { home, destRoot, sessionsRoot, warnings, lease, names, text };
}

describe('the shared skills folder of overlapping sessions', () => {
  it('a single session finds exactly its own grant, and an earlier shift or legacy content is removed', () => {
    const s = setup();
    mkdirSync(join(s.destRoot, 'legacy'), { recursive: true });
    writeFileSync(join(s.destRoot, 'legacy', 'SKILL.md'), 'old');
    const a = s.lease('a', [skill('one'), skill('Bad Name'), skill('one', 'dup')]);
    expect(a.granted).toEqual(['one']);
    expect(s.names()).toEqual(['one']);
    expect(readFileSync(join(s.destRoot, 'one', 'references', 'r.md'), 'utf8')).toBe('ref');
    expect(JSON.parse(readFileSync(join(a.own?.dir as string, SKILLS_MANIFEST), 'utf8'))).toEqual([
      { name: 'one', hash: skillHash(skill('one')) },
    ]);
    a.end();
    // nobody holds anything: the folder is gone, as with an empty grant before
    expect(existsSync(s.destRoot)).toBe(false);
  });

  it('holds the union of the live sessions; a later start never changes or removes a live session skill', () => {
    const s = setup();
    const a = s.lease('shift-a', [skill('sa'), skill('both')]);
    const before = statSync(join(s.destRoot, 'both', 'SKILL.md'));
    const b = s.lease('chat-b', [skill('sb'), skill('both')]);
    expect(b.granted).toEqual(['sb', 'both']);
    expect(s.names()).toEqual(['both', 'sa', 'sb']);
    // the shared skill was kept as it was, not rewritten
    const after = statSync(join(s.destRoot, 'both', 'SKILL.md'));
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    // the second session ends first: only what it alone held goes
    b.end();
    expect(s.names()).toEqual(['both', 'sa']);
    expect(s.text('sa')).toBe(skill('sa').files['SKILL.md']);
    a.end();
    expect(s.names()).toEqual([]);
  });

  it('refuses a skill a live session holds with other content, with a warning, and leaves that copy alone', () => {
    const s = setup();
    const a = s.lease('shift-a', [skill('same')]);
    const b = s.lease('chat-b', [skill('same', 'other'), skill('mine')]);
    expect(b.granted).toEqual(['mine']);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toContain('same');
    expect(s.text('same')).toBe(skill('same').files['SKILL.md']);
    // b's manifest does not claim the refused skill, so b's end leaves it
    b.end();
    expect(s.names()).toEqual(['same']);
    a.end();
  });

  it('removes a skill only a dead (crashed) session held at the next start, keeps a live one', () => {
    const s = setup();
    const live = s.lease('live', [skill('kept')]);
    // a crashed session: its manifest is still on disk but it is not live in this process
    const dead = join(s.sessionsRoot, 'crashed.0000aaaa');
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, SKILLS_MANIFEST), JSON.stringify([{ name: 'gone', hash: 'x' }]));
    mkdirSync(join(s.destRoot, 'gone'), { recursive: true });
    writeFileSync(join(s.destRoot, 'gone', 'SKILL.md'), 'crashed');
    // a dead session's same-name skill with other content is no conflict
    const next = s.lease('next', [skill('new')]);
    expect(next.granted).toEqual(['new']);
    expect(s.names()).toEqual(['kept', 'new']);
    // releaseSkills alone (no start) does the same
    mkdirSync(join(s.destRoot, 'gone'), { recursive: true });
    releaseSkills(s.destRoot, s.home, s.sessionsRoot);
    expect(s.names()).toEqual(['kept', 'new']);
    next.end();
    live.end();
    expect(s.names()).toEqual([]);
  });

  it('sees holders under every sessions root that shares the folder', () => {
    const s = setup();
    const other = join(s.home, 'other-sessions');
    const own = openSessionDir(other, 'acct');
    leaseSkills({
      destRoot: s.destRoot,
      trustedRoot: s.home,
      sessionsRoot: other,
      ownDir: own.dir,
      skills: [skill('x')],
    });
    const own2 = openSessionDir(s.sessionsRoot, 'main');
    const l = leaseSkills({
      destRoot: s.destRoot,
      trustedRoot: s.home,
      sessionsRoot: [s.sessionsRoot, other],
      ownDir: own2.dir,
      skills: [skill('y')],
    });
    expect(l.granted).toEqual(['y']);
    expect(s.names()).toEqual(['x', 'y']);
    own2.remove();
    l.release();
    l.release(); // idempotent
    // the session under the other root is still live: its skill stays
    expect(s.names()).toEqual(['x']);
    own.remove();
    releaseSkills(s.destRoot, s.home, [s.sessionsRoot, other]);
    expect(s.names()).toEqual([]);
  });

  it('never follows a link: a linked skills folder is refused, a link inside it is removed, not its target', () => {
    const s = setup();
    const outside = join(tmp(), 'outside');
    mkdirSync(join(outside, 'keep'), { recursive: true });
    writeFileSync(join(outside, 'keep', 'f'), 'x');
    mkdirSync(s.destRoot, { recursive: true });
    symlinkSync(join(outside, 'keep'), join(s.destRoot, 'evil'));
    const a = s.lease('a', [skill('one')]);
    expect(s.names()).toEqual(['one']);
    expect(readFileSync(join(outside, 'keep', 'f'), 'utf8')).toBe('x');
    a.end();
    // the skills folder itself swapped for a link
    symlinkSync(outside, s.destRoot);
    const own = openSessionDir(s.sessionsRoot, 'b');
    expect(() =>
      leaseSkills({
        destRoot: s.destRoot,
        trustedRoot: s.home,
        sessionsRoot: s.sessionsRoot,
        ownDir: own.dir,
        skills: [],
      }),
    ).toThrow(/symbolic link/);
    // release never throws and never empties the link target
    releaseSkills(s.destRoot, s.home, s.sessionsRoot);
    expect(readFileSync(join(outside, 'keep', 'f'), 'utf8')).toBe('x');
    own.remove();
  });
});
