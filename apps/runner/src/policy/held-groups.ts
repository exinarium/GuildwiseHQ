import { groupHash, type HeldAction, type HeldRecord, heldAction, heldVersion } from './held.ts';

/**
 * Grouped approvals: held items of one environment setup or one DevOps request wait together and are answered with one
 * yes. The key comes only from the item itself (the runner computes it; the server never names a group). Deploys,
 * recipe writes, releases, secrets, vault and provider changes and chats are never grouped: each is its own decision.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** What a held item says about itself for grouping. */
type Groupable = Pick<HeldRecord, 'kind' | 'replay'>;

/** `env:<projectId>` for an environment check or test-services internet, `devops:<requestId>` for a DevOps run. */
export function groupKeyOf(r: Groupable): string | null {
  const body = r.replay?.body;
  if (!isObj(body)) return null;
  if (r.replay.type === 'command') {
    if (body.command !== 'env.ensure' || !isObj(body.payload)) return null;
    const p = body.payload.projectId;
    return typeof p === 'string' && p ? `env:${p}` : null;
  }
  if (r.replay.type === 'test.recipe') {
    const p = body.projectId;
    return typeof p === 'string' && p ? `env:${p}` : null;
  }
  if (r.replay.type === 'shift.start') {
    const d = body.devops;
    const id = isObj(d) ? d.requestId : undefined;
    return typeof id === 'string' && id ? `devops:${id}` : null;
  }
  return null;
}

/** The repositories (normalized remotes) an `env.ensure` item prepares. */
export function envRepos(r: Groupable): string[] {
  const body = r.replay?.body;
  if (r.replay?.type !== 'command' || !isObj(body) || body.command !== 'env.ensure' || !isObj(body.payload))
    return [];
  const repos = body.payload.repos;
  return Array.isArray(repos)
    ? repos
        .map((x) => (isObj(x) ? x.remoteUrlNormalized : undefined))
        .filter((x): x is string => typeof x === 'string')
    : [];
}

/** The card repository a DevOps shift start works on, when it says. */
export function shiftRemote(r: Groupable): string | null {
  const body = r.replay?.body;
  if (r.replay?.type !== 'shift.start' || !isObj(body) || !isObj(body.devops)) return null;
  const card = body.devops.card;
  const remote = isObj(card) ? card.remoteUrlNormalized : undefined;
  return typeof remote === 'string' && remote ? remote : null;
}

/**
 * The open group (one with a member still held) a new item joins: one with its own key, or for a DevOps run, the
 * environment group whose `env.ensure` prepares its card repository. For an environment item, a DevOps group whose run
 * works on one of its repositories. The oldest wins; groups are never merged after the fact.
 */
export function groupFor(item: Groupable, open: readonly HeldRecord[]): { id: string; key: string } | null {
  const key = groupKeyOf(item);
  if (!key) return null;
  const held = open.filter((r) => r.state === 'held' && r.group);
  const same = held.find((r) => r.group?.key === key);
  if (same?.group) return { id: same.group.id, key };
  if (key.startsWith('devops:')) {
    const remote = shiftRemote(item);
    if (remote) {
      const env = held.find((r) => r.group?.key.startsWith('env:') && envRepos(r).includes(remote));
      if (env?.group) return { id: env.group.id, key };
    }
  } else {
    const repos = envRepos(item);
    if (repos.length) {
      const dev = held.find(
        (r) => r.group?.key.startsWith('devops:') && repos.includes(shiftRemote(r) ?? ''),
      );
      if (dev?.group) return { id: dev.group.id, key };
    }
  }
  return null;
}

/** A group as shown: the members, every action in member order, and its hash. */
export interface HeldGroupView {
  id: string;
  hash: string;
  summary: string;
  members: HeldRecord[];
  actions: HeldAction[];
  ranWithout: string[];
  createdAt: string;
  expiresAt: string;
}

/** A member's actions; an item without exact actions counts as one `item` action (its summary). */
export function memberActions(r: HeldRecord): HeldAction[] {
  if (r.actions?.length) return r.actions;
  return [heldAction('item', r.summary, { id: r.id, kind: r.kind, version: r.version ?? heldVersion(r) })];
}

const VERB: Record<string, string> = {
  'shift.start': 'run DevOps outside the box',
  'test.recipe': 'internet for the test services',
  'ci.secret': 'a secret for CI',
};

/** One line: `Set up <names>: <verbs>[; runs without your yes: <n> step(s)]` (at most 300 characters). */
export function groupSummary(members: readonly HeldRecord[]): string {
  const names = new Set<string>();
  for (const m of members) {
    const body = m.replay?.body;
    if (
      m.replay?.type === 'command' &&
      isObj(body) &&
      isObj(body.payload) &&
      Array.isArray(body.payload.repos)
    )
      for (const x of body.payload.repos) if (isObj(x) && typeof x.name === 'string') names.add(x.name);
  }
  const verbs: string[] = [];
  const tools: string[] = [];
  let deps = 0;
  let paths = 0;
  const add = (v: string) => {
    if (!verbs.includes(v)) verbs.push(v);
  };
  for (const m of members) {
    if (!m.actions?.length) {
      add(VERB[m.replay?.type] ?? m.summary);
      continue;
    }
    for (const a of m.actions) {
      if (a.kind === 'tool.install') {
        const t = [a.fields.name ?? a.fields.tool, a.fields.version].filter(Boolean).join(' ');
        if (t && !tools.includes(t)) tools.push(t);
        add('\u0000tools');
      } else if (a.kind === 'deps.install') {
        deps++;
        add('\u0000deps');
      } else if (a.kind === 'path.write') {
        paths++;
        add('\u0000paths');
      } else add(a.kind === 'internet' ? 'internet for the test services' : a.label);
    }
  }
  const text = verbs.map((v) =>
    v === '\u0000tools'
      ? `install ${tools.join(' and ')}`
      : v === '\u0000deps'
        ? `install dependencies (${deps} ${deps === 1 ? 'repository' : 'repositories'})`
        : v === '\u0000paths'
          ? `write to ${paths} ${paths === 1 ? 'folder' : 'folders'}`
          : v,
  );
  const ran = new Set(members.flatMap((m) => m.ranWithout ?? [])).size;
  const head = `Set up ${names.size ? [...names].join(', ') : 'a project'}: ${text.join(', ')}`;
  const tail = ran ? `; runs without your yes: ${ran} step${ran === 1 ? '' : 's'}` : '';
  const line = `${head}${tail}`;
  return line.length <= 300 ? line : `${line.slice(0, 297)}...`;
}

/** Splits held records into groups of two or more (oldest first) and single items (unchanged). */
export function groupsOf(
  records: readonly HeldRecord[],
  pairing: string,
): { groups: HeldGroupView[]; single: HeldRecord[] } {
  const byId = new Map<string, HeldRecord[]>();
  const single: HeldRecord[] = [];
  for (const r of records) {
    if (r.state !== 'held') continue;
    if (!r.group) {
      single.push(r);
      continue;
    }
    const list = byId.get(r.group.id) ?? [];
    list.push(r);
    byId.set(r.group.id, list);
  }
  const groups: HeldGroupView[] = [];
  for (const [id, list] of byId) {
    if (list.length < 2) {
      single.push(...list);
      continue;
    }
    const members = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    groups.push({
      id,
      hash: groupHash(pairing, id, members),
      summary: groupSummary(members),
      members,
      actions: members.flatMap(memberActions),
      ranWithout: [...new Set(members.flatMap((m) => m.ranWithout ?? []))].slice(0, 20),
      createdAt: members[0]?.createdAt ?? '',
      expiresAt: members.map((m) => m.expiresAt).sort()[0] ?? '',
    });
  }
  single.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  groups.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { groups, single };
}

/** The full text of a group: what `approve <gid>` prints and the page shows. */
export function groupDetail(g: HeldGroupView): string {
  const lines = [g.summary, '', 'Waiting for your yes (exactly these; anything else or changed asks again):'];
  g.actions.forEach((a, i) => {
    lines.push(`  ${i + 1}. ${a.label}`);
    for (const [k, v] of Object.entries(a.fields))
      if (a.kind !== 'item') lines.push(`       ${k.padEnd(9)} ${v}`);
  });
  if (g.ranWithout.length) {
    lines.push('Runs without your yes:');
    for (const l of g.ranWithout) lines.push(`  - ${l}`);
  }
  lines.push('', 'Each step:');
  for (const m of g.members)
    lines.push(`  [${m.kind} ${m.id}] ${m.summary}`, ...m.detail.split('\n').map((l) => `      ${l}`));
  lines.push(`group ${g.id}   hash ${g.hash}`);
  return lines.join('\n');
}
