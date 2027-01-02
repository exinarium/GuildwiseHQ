#!/usr/bin/env node
// Mock agent process (docs/ARCHITECTURE.md section 12.3). Standalone: node builtins only, talks to the runner
// exclusively through the real `aom` CLI. Stdout is JSON lines of RuntimeEvent.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { deskChatTurn } from './mock-desk-chat.ts';
import { MOCK_SCAN_PROMPT_ENV, type MockScanTask, scanTaskFromPrompt } from './mock-scan.ts';
import { vaultFileContent, vaultFileStep } from './mock-vault-file.ts';

type Action =
  | 'ok'
  | 'changes'
  | 'fail'
  | 'question'
  | 'crash'
  | 'hang'
  | 'no_report'
  | 'edit_outside_scope'
  | 'devops'
  | 'devops_install'
  /** A builder asks DevOps to add a dependency in its worktree (`aom devops install npm add ...`), then builds as usual. */
  | 'deps_install'
  | 'fabricate'
  | 'uncited'
  | 'answer'
  | 'escalate'
  /** Adds a follow-up to the project backlog (`aom backlog suggest`), then carries on with the stage as usual. */
  | 'suggest'
  /**
   * Files a document for the owner's approval (`aom doc file`), then carries on with the stage as usual: Markdown in a
   * build stage, an HTML file in any other stage (design included).
   */
  | 'doc_file'
  /** Architect: the first report contains a (fake) secret, the runner refuses it, the report is rewritten clean. */
  | 'secret';

interface FeedItem {
  kind: string;
  url: string;
  title: string;
  source: string;
  publishedAt: string;
  summary: string;
  transcript?: { status: string; path?: string };
}

interface Brief {
  shift: { stage: string; kind?: string; outcomes: Array<{ id: string; kind: string; data: string }> };
  question?: {
    deskItemId: string;
    level: string;
    text: string;
    recommendation?: string;
    ledgerMatches: Array<{ title: string; body: string }>;
  };
  feed?: { candidates: FeedItem[]; seenUrls: string[]; taste?: string; tasteSeed?: string[] };
  standingOrders?: Array<{ title: string }>;
  ledger?: Array<{ title: string; body: string }>;
  card: {
    ref: string;
    /** The client ticket of an intake card (with isClientRef); absent from older servers. */
    workRef?: string;
    isClientRef?: boolean;
    title: string;
    cardType: string;
    reworkRound: number;
    investigationOnly?: boolean;
    completionAction?: string | null;
    fields: Record<string, unknown>;
  };
  handoffs?: Array<{ stage: string; outcome?: string; note?: string }>;
  /** Architect and BA: where the report goes / was recorded (Investigate & design). */
  investigation?: {
    reportPath: string;
    location: string;
    investigationOnly?: boolean;
    /** Designing before the dependencies landed: a read-only checkout, assumptions required. */
    readOnly?: boolean;
    unlandedDependencies?: Array<{ ref: string; title: string; status: string }>;
    report?: { reportPath: string; location: string; summary: string };
  };
  /** Design review shift (code v9): the criteria to check the design against. */
  designReview?: { round: number; acceptanceCriteria: string[] };
}

const emit = (ev: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(ev)}\n`);
const stepMs = Number(process.env.AOM_MOCK_STEP_MS) || 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MOCK_CHECKLIST = JSON.stringify({
  items: [{ kind: 'acceptance', text: 'mock criterion', class: 'required', verdict: 'met', reason: 'mock' }],
});

function aom(args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync('aom', args, { encoding: 'utf8', shell: process.platform === 'win32' });
  return {
    code: r.status ?? 1,
    out: r.stdout ?? '',
    err: (r.stderr ?? '') + (r.error ? String(r.error) : ''),
  };
}

function sh(cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
}

/** How many shifts of this card+stage ran before this one (persisted so crashed shifts still count). */
/** What commit messages call the card: its client ticket on an intake card (never the internal ref), else its ref. */
const commitRef = (brief: Brief): string =>
  brief.card.isClientRef && brief.card.workRef ? brief.card.workRef : brief.card.ref;

function attemptIndex(brief: Brief): number {
  const dir = process.env.AOM_MOCK_STATE_DIR;
  if (!dir) return (brief.handoffs ?? []).filter((h) => h.stage === brief.shift.stage).length;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${brief.card.ref}.${brief.shift.stage}.count`);
  let n = 0;
  try {
    n = Number.parseInt(readFileSync(file, 'utf8'), 10) || 0;
  } catch {
    // first attempt
  }
  writeFileSync(file, String(n + 1));
  return n;
}

function pickAction(brief: Brief, index: number): Action {
  const script = brief.card.fields.mock;
  if (script && typeof script === 'object') {
    const list = (script as Record<string, unknown>)[brief.shift.stage];
    if (Array.isArray(list) && typeof list[index] === 'string') return list[index] as Action;
  }
  return 'ok';
}

function buildWork(brief: Brief): void {
  const round = brief.card.reworkRound + 1;
  mkdirSync('.guildwise-mock', { recursive: true });
  writeFileSync(join('.guildwise-mock', `${brief.card.ref}.txt`), `round ${round}\n${brief.card.title}\n`);
  writeFileSync(
    join('.guildwise-mock', `${brief.card.ref}.test.txt`),
    `unit-test-like file for ${brief.card.ref}, round ${round}\n`,
  );
  sh('git', ['add', '-A']);
  sh('git', [
    'commit',
    '--no-verify',
    '--allow-empty',
    '-m',
    `mock build round ${round}: ${commitRef(brief)}`,
  ]);
}

/** `doc_file`: a file of the working directory becomes a document waiting for approval; the answer is a progress line. */
function fileDocument(brief: Brief): void {
  const stage = brief.shift.stage;
  const html = stage !== 'build';
  mkdirSync('.guildwise-mock', { recursive: true });
  const file = join('.guildwise-mock', `${brief.card.ref}-${stage}.${html ? 'html' : 'md'}`);
  writeFileSync(
    file,
    html
      ? `<!doctype html>\n<html><body><h1>${brief.card.ref} ${stage}</h1></body></html>\n`
      : `# ${brief.card.ref} ${stage}\n\nFiled from the ${stage} shift.\n`,
  );
  const r = aom([
    'doc',
    'file',
    '--file',
    file,
    '--title',
    `${brief.card.ref} ${stage} notes`,
    '--tags',
    'mock',
  ]);
  emit({
    kind: 'progress',
    text: `mock doc file: ${(r.code === 0 ? r.out : `refused: ${r.err}`).trim()}`.slice(0, 300),
  });
}

async function report(brief: Brief, action: Action): Promise<{ code: number; out: string; err: string }> {
  const stage = brief.shift.stage;
  if (action === 'doc_file') fileDocument(brief);
  if (brief.card.cardType === 'research') {
    if (brief.shift.outcomes.some((o) => o.id === 'published')) return checkerWork(brief, action);
    if (brief.shift.outcomes.some((o) => o.id === 'handoff')) return researcherWork(brief);
  }
  if (brief.shift.outcomes.some((o) => o.data === 'candidates' || o.data === 'digest'))
    return feedWork(brief, action);
  if (brief.shift.outcomes.some((o) => o.data === 'designReview')) return designReviewWork(brief);
  if (brief.shift.outcomes.some((o) => o.data === 'investigation')) return architectWork(brief, action);
  const failing = action === 'changes' || action === 'fail';
  const outcomes = brief.shift.outcomes;
  const has = (id: string) => outcomes.some((o) => o.id === id);

  // lean team: the planner writes the Card Brief and hands the planning note to the architect.
  if (has('planned')) {
    aom(['brief', '--text', `mock Card Brief for ${brief.card.ref}: build what the card says.`]);
    return aom(['plan', '--note', `mock planning note for ${brief.card.ref}`]);
  }
  if (has('handoff') && !failing)
    return aom([
      'handoff',
      '--note',
      `mock ${stage} round ${brief.card.reworkRound + 1}`,
      // lean team handoffs carry the build and unit test evidence
      ...(outcomes.find((o) => o.id === 'handoff')?.data === 'buildHandoff'
        ? [
            '--build-command',
            'mock build',
            '--build-result',
            'mock: build ok',
            '--test-command',
            'mock unit tests',
            '--test-result',
            'mock: 3 passed',
          ]
        : []),
    ]);
  if (has('approve') && has('changes')) {
    return failing
      ? aom([
          'review',
          'changes',
          '--reason',
          'missed_requirement',
          '--score',
          '2',
          '--risk',
          'low',
          '--risk-analysis',
          'mock risk analysis',
          '--criteria-missed',
          'mock criterion',
          '--note',
          'mock: changes requested',
        ])
      : aom([
          'review',
          'approve',
          '--score',
          '4',
          '--checklist',
          MOCK_CHECKLIST,
          '--risk',
          'low',
          '--risk-analysis',
          'mock risk analysis',
          '--note',
          'mock approve',
        ]);
  }
  if (has('pass') && has('fail')) {
    return failing
      ? aom(['test', 'fail', '--title', 'Mock bug', '--note', 'mock failure', '--evidence', 'mock: 1 failed'])
      : aom(['test', 'pass', '--evidence', 'mock: 1 passed', '--command', 'mock test']);
  }
  // M7: the BA claims Finalize and runs the card's own completion action (an agent never chooses it).
  if (has('finalized')) {
    // An investigation-only card: record the architect's result first (ledger + PROJECT.md), then finalize; a report in
    // the vault needs no git step.
    if (brief.card.investigationOnly === true) {
      const rec = aom([
        'investigation',
        'record',
        '--title',
        `Investigation ${brief.card.ref}: ${brief.card.title}`,
        '--summary-file',
        tmpText('summary.md', `${brief.investigation?.report?.summary ?? 'Investigated.'}\n`),
        ...(brief.card.fields.mockDecision === true ? ['--decision'] : []),
      ]);
      emit({
        kind: 'progress',
        text: `mock BA: investigation record: ${(rec.code === 0 ? rec.out : rec.err).trim()}`.slice(0, 300),
      });
      return aom([
        'finalize',
        '--note',
        `mock BA: ${brief.card.ref} investigated`,
        '--checklist',
        MOCK_CHECKLIST,
      ]);
    }
    // M8: a card that came from a ticket gets its outside update drafted first (`fields.mockOutbound` overrides the text;
    // a blocked draft is rewritten once, as the real BA would).
    if (typeof brief.card.fields.externalRef === 'string' && brief.card.fields.externalRef.trim()) {
      const mock = (brief.card.fields.mockOutbound ?? {}) as { kind?: string; body?: string };
      const clean = `${brief.card.title} is done and ready.`;
      for (const body of [mock.body, clean].filter((b): b is string => !!b)) {
        if (aom(['outbound', 'draft', '--kind', mock.kind ?? 'resolution', '--body', body]).code === 0) break;
      }
    }
    return aom(['finalize', '--note', `mock BA: ${brief.card.ref} is ready`, '--checklist', MOCK_CHECKLIST]);
  }
  const wanted = outcomes.find((o) => o.kind === (failing ? 'failure' : 'success')) ?? outcomes[0];
  if (!wanted) return { code: 1, out: '', err: `no outcomes for stage ${stage}` };
  const args = ['outcome', wanted.id, '--note', `mock ${stage} ${wanted.id}`];
  return aom(args);
}

/** A conflicted file with both sides kept (the mock architect never changes behaviour while resolving a merge). */
const keepBothSides = (text: string): string =>
  text
    .split('\n')
    .filter((l) => !/^(<{7} |={7}$|>{7} )/.test(l))
    .join('\n');

/**
 * Scripted design reviewer (code v9 Design review): reads the design report in the worktree and sends the design back
 * with "Acceptance criterion not addressed: <line>" for the first criterion none of whose key words (5+ letters) the
 * report mentions; approves otherwise. Changes nothing in the worktree.
 */
async function designReviewWork(brief: Brief): Promise<{ code: number; out: string; err: string }> {
  const path = brief.investigation?.reportPath;
  const text = (
    path && existsSync(path) ? readFileSync(path, 'utf8') : (brief.investigation?.report?.summary ?? '')
  ).toLowerCase();
  const criteria = brief.designReview?.acceptanceCriteria ?? [];
  const words = (c: string) => (c.toLowerCase().match(/[a-z0-9-]{5,}/g) ?? []) as string[];
  const missing = criteria.find((c) => words(c).length > 0 && !words(c).some((w) => text.includes(w)));
  const checklist = join(
    mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'design-review-')),
    'criteria.json',
  );
  writeFileSync(
    checklist,
    JSON.stringify(
      criteria.map((c) => ({ criterion: c.slice(0, 500), verdict: c === missing ? 'missing' : 'addressed' })),
    ),
  );
  if (missing)
    return aom([
      'design-review',
      'send-back',
      '--reason',
      `Acceptance criterion not addressed: ${missing}`.slice(0, 2000),
      '--checklist-file',
      checklist,
    ]);
  return aom([
    'design-review',
    'approve',
    '--note',
    `mock design review: the design addresses all ${criteria.length} acceptance criteria`,
    '--checklist-file',
    checklist,
  ]);
}

/**
 * Scripted architect (Investigate & design). Resolves a main-branch merge that is waiting in the worktree (keeping both
 * sides), writes the report at the path the brief names (committed in the repository, or in the scratch directory for
 * the vault location) and reports with `aom design` (handoff to build) or `aom investigate` (investigation-only).
 * Action `secret`: the first report holds a fake token, the runner refuses it, the report is rewritten and reported again.
 */
async function architectWork(
  brief: Brief,
  action: Action,
): Promise<{ code: number; out: string; err: string }> {
  const waiting = spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { encoding: 'utf8' });
  if (waiting.status === 0) {
    const files = (
      spawnSync('git', ['diff', '--name-only', '--diff-filter=U'], { encoding: 'utf8' }).stdout ?? ''
    )
      .split('\n')
      .filter(Boolean);
    for (const f of files) {
      writeFileSync(f, keepBothSides(readFileSync(f, 'utf8')));
      sh('git', ['add', f]);
    }
    sh('git', ['commit', '--no-edit', '--no-verify']);
    const v = aom(['git', 'verify-merge']);
    emit({
      kind: 'progress',
      text: `mock architect: resolved the main merge (${files.length} file(s)): ${v.out.trim()}`.slice(
        0,
        300,
      ),
    });
  }
  const inv = brief.investigation;
  const path = inv?.reportPath ?? `docs/investigations/${brief.card.ref}.md`;
  // Read-only checkout (designing before a dependency lands): nothing is committed, the report is written in the scratch
  // directory like a vault report, and the design records its assumptions about the unlanded dependencies.
  const readOnly = inv?.readOnly === true;
  const vault = inv?.location === 'vault' || readOnly;
  const body = (leak: boolean) =>
    [
      `# ${brief.card.ref}: ${brief.card.title}`,
      '',
      '## Findings',
      'Mock findings from reading the code and the other repositories.',
      '',
      '## Design',
      'Change the module the card names; keep the acceptance criteria mapped to tests.',
      ...(leak ? ['', `token = ghp_${'a1B2c3D4e5F6g7H8i9J0'.repeat(2)}`] : []),
      '',
    ].join('\n');
  const file = vault ? join(process.env.TMPDIR ?? tmpdir(), basename(path)) : path;
  const write = (leak: boolean) => {
    if (!vault) mkdirSync(dirname(path), { recursive: true });
    writeFileSync(file, body(leak));
    if (!vault) {
      sh('git', ['add', '-A']);
      // (empty when a retried shift writes the same report again)
      sh('git', ['commit', '--no-verify', '--allow-empty', '-m', `mock investigation: ${commitRef(brief)}`]);
    }
  };
  const verb = brief.shift.outcomes.some((o) => o.id === 'report') ? 'investigate' : 'design';
  const summary = `Mock ${verb} summary for ${brief.card.ref}: follow ${path}.`;
  const deps = inv?.unlandedDependencies ?? [];
  const assumptionArgs =
    verb === 'design' && readOnly
      ? deps.length
        ? deps.flatMap((d) => [
            '--assumption',
            `Mock: ${d.ref} lands as its spec describes | ${d.ref} | the mock design would be revised`,
          ])
        : ['--no-assumptions', 'mock: no unlanded dependency is named']
      : [];
  const send = () => aom([verb, '--report', file, '--summary', summary, ...assumptionArgs]);
  write(action === 'secret');
  const first = send();
  if (action === 'secret' && first.code !== 0) {
    emit({
      kind: 'progress',
      text: `mock architect: first report refused: ${first.err.trim()}`.slice(0, 300),
    });
    write(false);
    return send();
  }
  return first;
}

const DEFAULT_ITEMS: FeedItem[] = [
  ...[1, 2].map((n) => ({
    kind: 'article',
    url: `https://example.test/${n}`,
    title: `Mock item ${n}`,
    source: 'example.test',
    publishedAt: '2026-10-02',
    summary: `Mock summary of item ${n}`,
  })),
  // The mock runtime answers `aom transcript` for it with a fake transcript.
  {
    kind: 'video',
    url: 'https://video.example.test/watch/3',
    title: 'Mock video 3',
    source: 'video.example.test',
    publishedAt: '2026-10-02',
    summary: 'Mock summary of video 3',
  },
];

const tmpText = (name: string, text: string): string => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'mock-agent-'));
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
};
const tmpJson = (name: string, value: unknown): string => tmpText(name, JSON.stringify(value));

/** "Opens" a page the way Claude's WebFetch tool shows up in the runtime stream: the runner records it. */
async function openPage(url: string): Promise<void> {
  emit({ kind: 'tool', name: 'WebFetch', summary: url });
  await sleep(stepMs);
}

const skipTitles = (taste: string | undefined): string[] =>
  [...(taste ?? '').matchAll(/^- Skip \S+ like "([^"]+)"/gm)].map((m) => m[1] as string);

/**
 * Scripted feed work (M5). Scout: opens every page of `card.fields.mockFeed.items` (default: two example items) and
 * hands them off as candidates; action `fabricate` also reports a page it never opened, is rejected by the runner and
 * retries without it. Curator: reads taste.md, takes the candidates (skipping titles the taste file says to skip) up to
 * the card's maximum per kind and posts the digest, optionally proposing a taste rule.
 */
async function feedWork(brief: Brief, action: Action): Promise<{ code: number; out: string; err: string }> {
  const fields = brief.card.fields as {
    mockFeed?: { items?: FeedItem[]; proposeRule?: string };
    maxItems?: number;
    maxPerKind?: Record<string, number>;
  };
  const wantsCandidates = brief.shift.outcomes.some((o) => o.data === 'candidates');
  if (wantsCandidates) {
    const items = fields.mockFeed?.items ?? DEFAULT_ITEMS;
    for (const i of items) await openPage(i.url);
    // Videos and podcasts: the scout looks up their transcript (the runner stores it and attaches the reference).
    for (const i of items.filter((x) => x.kind === 'video' || x.kind === 'podcast')) {
      const t = aom(['transcript', '--url', i.url]);
      emit({
        kind: 'progress',
        text: `mock scout: transcript of ${i.url}: ${t.out.split('\n')[0]?.trim() ?? ''}`.slice(0, 300),
      });
    }
    if (action === 'fabricate') {
      const fake: FeedItem = {
        ...DEFAULT_ITEMS[0],
        url: 'https://fabricated.example.test/never-opened',
        title: 'Fabricated item',
      } as FeedItem;
      const first = aom([
        'handoff',
        '--note',
        'mock scout (with a fabricated item)',
        '--data-file',
        tmpJson('candidates.json', { items: [...items, fake] }),
      ]);
      emit({
        kind: 'progress',
        text: `mock scout: first report ${first.code === 0 ? 'accepted' : `rejected: ${first.err.trim()}`}`,
      });
      if (first.code === 0) return first;
    }
    return aom([
      'handoff',
      '--note',
      `mock scout found ${items.length} candidate(s)`,
      '--data-file',
      tmpJson('candidates.json', { items }),
    ]);
  }
  // curator
  const taste = brief.feed?.taste;
  // taste.md as the curator read it at shift start: one progress line per rule (progress lines are short)
  const tasteLines = (taste ?? '').split('\n').filter((l) => l.startsWith('- '));
  emit({ kind: 'progress', text: `mock taste: ${taste ? `${tasteLines.length} rule line(s)` : 'none'}` });
  for (const l of tasteLines) emit({ kind: 'progress', text: `mock taste rule: ${l.slice(0, 400)}` });
  // Explicit rules the manager set on the Interests page (docs/design/interests.md): `skip "<title>"` drops a candidate.
  const seed = brief.feed?.tasteSeed ?? [];
  emit({ kind: 'progress', text: `mock taste seed: ${seed.length} rule(s)` });
  for (const r of seed) emit({ kind: 'progress', text: `mock taste seed rule: ${r.slice(0, 400)}` });
  if (taste?.includes('aom:section'))
    emit({ kind: 'progress', text: 'mock taste: managed section NOT stripped' });
  else emit({ kind: 'progress', text: 'mock taste: managed section stripped' });
  const skip = [
    ...skipTitles(taste),
    ...seed.flatMap((r) => [...r.matchAll(/skip "([^"]+)"/gi)].map((m) => m[1] as string)),
  ];
  // One top-N across kinds (a legacy per-kind maximum counts as the sum of its values).
  const max =
    fields.maxItems ??
    (fields.maxPerKind ? Object.values(fields.maxPerKind).reduce((a, b) => a + b, 0) || 10 : 10);
  const picked: FeedItem[] = [];
  for (const c of brief.feed?.candidates ?? []) {
    if (skip.includes(c.title)) continue;
    if (picked.length >= max) break;
    picked.push(c);
  }
  const data: Record<string, unknown> = { items: picked };
  if (fields.mockFeed?.proposeRule && picked[0])
    data.tasteRuleProposal = { rule: fields.mockFeed.proposeRule, evidenceUrls: [picked[0].url] };
  if (picked.length === 0) return aom(['digest', '--none', '--note', 'mock curator: nothing qualified']);
  return aom([
    'digest',
    '--file',
    tmpJson('digest.json', data),
    '--note',
    `mock curator picked ${picked.length} of ${brief.feed?.candidates.length ?? 0}`,
  ]);
}

interface MockClaim {
  text: string;
  url: string;
  title?: string;
  /** `video` or `podcast`: the researcher and the checker fetch its transcript with `aom transcript`. */
  kind?: string;
  supported?: boolean;
}

const DEFAULT_CLAIMS: MockClaim[] = [1, 2].map((n) => ({
  text: `Mock claim ${n} about the question`,
  url: `https://example.test/research/${n}`,
  title: `Mock source ${n}`,
}));

const claimsOf = (brief: Brief): MockClaim[] =>
  (brief.card.fields as { mockResearch?: { claims?: MockClaim[] } }).mockResearch?.claims ?? DEFAULT_CLAIMS;

/**
 * Scripted research (M6). Researcher: opens the page behind each scripted claim and hands off a draft that lists every
 * claim with its numbered reference; in a rework round it drops the claims the fact checker could not verify (those
 * with `supported: false`). Checker: sends the card back (`unsupported`) while the draft still contains an unsupported
 * claim; otherwise opens every cited page and publishes the note with its citations. Action `uncited` first tries to
 * publish without citations (the runner refuses) and then does it properly; action `fail` always sends it back.
 */
async function researcherWork(brief: Brief): Promise<{ code: number; out: string; err: string }> {
  const all = claimsOf(brief);
  const claims = brief.card.reworkRound > 0 ? all.filter((c) => c.supported !== false) : all;
  for (const c of claims) {
    await openPage(c.url);
    if (c.kind === 'video' || c.kind === 'podcast') {
      const t = aom(['transcript', '--url', c.url]);
      emit({
        kind: 'progress',
        text: `mock researcher: transcript of ${c.url}: ${t.out.split('\n')[0]?.trim() ?? ''}`.slice(0, 300),
      });
    }
  }
  const question = (brief.card.fields as { question?: string }).question ?? brief.card.title;
  const draft = [
    `# ${brief.card.title}`,
    '',
    `Question: ${question}`,
    '',
    ...claims.map((c, i) => `- ${c.text} [${i + 1}]`),
    '',
    'References',
    ...claims.map((c, i) => `${i + 1}. ${c.title ?? c.url} - ${c.url}`),
    '',
  ].join('\n');
  const file = tmpText('draft.md', draft);
  return aom(['handoff', '--note-file', file]);
}

async function checkerWork(
  brief: Brief,
  action: Action,
): Promise<{ code: number; out: string; err: string }> {
  const draft = [...(brief.handoffs ?? [])].reverse().find((h) => h.stage === 'research')?.note ?? '';
  const refs = [...draft.matchAll(/^\d+\.\s+(.*?)\s+-\s+(https?:\/\/\S+)\s*$/gm)].map((m) => ({
    title: m[1] as string,
    url: m[2] as string,
  }));
  const bad = claimsOf(brief).filter((c) => c.supported === false && draft.includes(c.text));
  if (action === 'fail' || bad.length > 0) {
    const what = bad.length ? bad.map((c) => `"${c.text}"`).join('; ') : 'a claim';
    return aom(['outcome', 'unsupported', '--note', `Not supported by the cited page: ${what}`]);
  }
  const title = brief.card.title;
  const noteFile = tmpText('note.md', `# ${title}\n\n${draft.replace(/^# .*\n/, '').trim()}\n`);
  if (action === 'uncited') {
    const first = aom(['publish', '--file', noteFile, '--title', title]);
    emit({
      kind: 'progress',
      text: `mock checker: publishing without citations ${first.code === 0 ? 'was accepted' : `was refused: ${first.err.trim().slice(0, 200)}`}`,
    });
    if (first.code === 0) return first;
  }
  const media = new Set(
    claimsOf(brief)
      .filter((c) => c.kind === 'video' || c.kind === 'podcast')
      .map((c) => c.url),
  );
  for (const r of refs) {
    // A video or podcast source is verified against its transcript (which also counts as opening it).
    if (media.has(r.url)) aom(['transcript', '--url', r.url]);
    else await openPage(r.url);
  }
  const cites = tmpJson(
    'citations.json',
    refs.map((r) => ({ url: r.url, title: r.title })),
  );
  return aom([
    'publish',
    '--file',
    noteFile,
    '--title',
    title,
    '--citations-file',
    cites,
    '--note',
    `Verified ${refs.length} source(s); published`,
  ]);
}

interface DevopsBrief extends Brief {
  devops: {
    summary: string;
    access: { allowInstall: boolean; allowDocker: boolean; allowedPaths: string[]; sudo: boolean };
    approval?: { action: string };
    hygiene?: { repos: unknown[] };
    /**
     * A "Scan with DevOps" request: the mock submits a fixed proposal (`[no_proposal]` in the request text skips it).
     * Read from the scan prompt (a scan may not call `aom card`), see mock-scan.ts.
     */
    scan?: MockScanTask['scan'];
  };
}

/** A scan asks for no access: only the approval path of a plain request reads it, and a scan never reaches that. */
const SCAN_ACCESS: DevopsBrief['devops']['access'] = {
  allowInstall: false,
  allowDocker: false,
  allowedPaths: [],
  sudo: false,
};

/**
 * DevOps shift (docs/ARCHITECTURE.md section 16.2). Deterministic: a request that needs more than the granted access
 * (see `needsApproval`) asks for approval unless the manager already approved it; anything else is "done". Tokens in
 * the request text drive failure paths: `[crash]`, `[hang]`, `[no_report]`.
 */
async function devopsMain(d: DevopsBrief['devops']): Promise<number> {
  // Loaded lazily: card shifts must start as fast as before (zod is not needed for them).
  const { needsApproval } = await import('@aom/shared/devops');
  for (let i = 1; i <= 3; i++) {
    emit({ kind: 'progress', text: `mock devops: step ${i}/3 (${d.summary.slice(0, 60)})` });
    await sleep(stepMs);
  }
  emit({ kind: 'usage', usage: { inputTokens: 500, outputTokens: 100 } });
  // M4: fixing the test environment is what lets the runner's mock environment check pass (see testing/environment.ts).
  markEnvironmentFixed(d.summary);
  if (d.summary.includes('[crash]')) {
    process.stderr.write('mock devops crash\n');
    return 1;
  }
  if (d.summary.includes('[hang]')) {
    for (;;) {
      emit({ kind: 'progress', text: 'mock hanging' });
      await sleep(100);
    }
  }
  if (d.summary.includes('[no_report]')) {
    emit({ kind: 'final', text: 'mock devops finished without reporting' });
    return 0;
  }
  // "Scan with DevOps": read-only; the mock proposes one install step and one website part, with a question about readiness.
  if (d.scan?.area === 'deploy') {
    // A deploy scan: look at Docker here with the fixed probe, adopt the first compose stack for the first local target.
    let note = 'no proposal';
    const target = d.scan.deploy?.targets.find((t) => t.kind === 'local_docker');
    if (target && !d.summary.includes('[no_proposal]')) {
      const probed = aom(['deploy', 'probe', '--local']);
      let stack:
        | {
            path: string;
            project?: string;
            services: Array<{ name: string; build?: string; database?: string }>;
          }
        | undefined;
      try {
        const r = JSON.parse(probed.out) as {
          report?: { composeFiles: Array<any> };
          result?: { report?: { composeFiles: Array<any> } };
        };
        const files = ((r.report ?? r.result?.report)?.composeFiles ?? []).filter(
          (c) => !c.unreadable && c.services.length > 0,
        );
        stack =
          files.find((c) => c.project && d.summary.includes(c.project)) ?? // the user named it in the scan dialog
          files.find((c) => c.services.some((x: { build?: string }) => x.build)) ?? // the app is built from code
          files[0];
      } catch {
        stack = undefined;
      }
      if (stack) {
        const app = stack.services.find((x) => x.build) ?? stack.services[0];
        const db = stack.services.find((x) => x.database === 'postgres');
        const { localAdoptEnv } = await import('@aom/shared');
        const env = localAdoptEnv({
          name: 'uat',
          label: 'Test copy',
          target: target.name,
          composeFile: stack.path,
          ...(stack.project ? { composeProject: stack.project } : {}),
          service: app?.name ?? 'app',
          imageName: `${stack.project ?? 'app'}-${app?.name ?? 'app'}`,
          ...(db
            ? {
                database: {
                  service: db.name,
                  dir: `${stack.path.slice(0, stack.path.lastIndexOf('/'))}/backups`,
                },
              }
            : {}),
        });
        const file = tmpJson('proposal.json', {
          area: 'deploy',
          deploy: { environments: [env] },
          items: [
            {
              path: '/environments/0',
              confidence: 'found',
              evidence: [{ probe: 'aom deploy probe --local' }],
            },
          ],
          questions: [],
          secretsNeeded: [],
          notes: 'Mock DevOps adopted the compose stack that is already running.',
          filesRead: ['docker-compose.yml'],
        });
        const sub = aom(['setup', 'propose', '--area', 'deploy', '--file', file]);
        note = sub.code === 0 ? 'proposal submitted' : `proposal refused: ${(sub.err || sub.out).trim()}`;
      } else note = 'no compose stack found';
    }
    const r = aom(['devops-done', '--summary', `mock deploy scan: ${note}`]);
    emit({
      kind: 'final',
      text: `mock devops deploy scan (${note}): ${r.code === 0 ? r.out.trim() : (r.err || r.out).trim()}`,
    });
    return 0;
  }
  if (d.scan) {
    const repo = d.scan.repos[0];
    let note = 'no proposal';
    if (repo && !d.summary.includes('[no_proposal]')) {
      const file = tmpJson('proposal.json', {
        area: 'run',
        run: {
          setup: [
            {
              name: 'Install packages',
              label: 'Install packages',
              template: 'install_packages',
              repoId: repo.repoId,
              cwd: '.',
              cmd: ['npm', 'ci'],
              when: 'changed:package-lock.json',
            },
          ],
          services: [
            {
              name: 'web',
              label: 'The website',
              template: 'web_app',
              repoId: repo.repoId,
              cwd: '.',
              cmd: ['node', 'index.js'],
              ports: [{ name: 'http', default: 3000, envVar: 'PORT', url: 'http://localhost:${port}/' }],
              health: { kind: 'none', graceSec: 3 },
              after: [],
            },
          ],
          notes: 'mock scan',
        },
        items: [
          { path: '/setup/0', confidence: 'found', evidence: [{ file: 'package.json', line: 1 }] },
          { path: '/services/0/ports/0/default', confidence: 'guessed', note: 'the usual port' },
          { path: '/services/0/health', confidence: 'unknown' },
        ],
        questions: [
          {
            path: '/services/0/health',
            question: 'Which page shows that the website is ready?',
            default: '/',
          },
        ],
        notes: 'Mock DevOps read index.js.',
        filesRead: ['index.js', 'README.md'],
      });
      const p = aom(['setup', 'propose', '--area', 'run', '--file', file]);
      note = p.code === 0 ? 'proposal submitted' : `proposal refused: ${(p.err || p.out).trim()}`;
    }
    const r = aom(['devops-done', '--summary', `mock scan: ${note}`]);
    emit({
      kind: 'final',
      text: `mock devops scan (${note}): ${r.code === 0 ? r.out.trim() : (r.err || r.out).trim()}`,
    });
    return 0;
  }
  // Replace a stored file document under the maintenance permission (`[vault_file:<PROJECT KEY>:<to>]`). The file is
  // written under the shift's scratch folder: the request folder is not one of the roots `vault-file` reads from.
  // A refusal (permission off) still ends the request as done: the refusal is in the DevOps log and in the summary.
  const vaultFile = vaultFileStep(d.summary);
  if (vaultFile) {
    const { name, title, body } = vaultFileContent(vaultFile.to);
    const dir = join(process.env.AOM_SCRATCH ?? process.cwd(), '.guildwise-mock');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, body);
    const v = aom([
      'maintenance',
      'vault-file',
      '--file',
      file,
      '--project',
      vaultFile.project,
      '--to',
      vaultFile.to,
      '--title',
      title,
    ]);
    const note = (v.code === 0 ? v.out.trim() : `maintenance refused: ${(v.err || v.out).trim()}`).slice(
      0,
      300,
    );
    const r = aom([
      'devops-done',
      '--summary',
      `mock: ${note}`,
      '--command',
      `aom maintenance vault-file --project ${vaultFile.project} --to ${vaultFile.to}`,
    ]);
    emit({
      kind: 'final',
      text: `mock devops vault file (${note}): ${r.code === 0 ? r.out.trim() : (r.err || r.out).trim()}`,
    });
    return 0;
  }
  // uat-runner-fixes-3 finding 2: an engineer that obeys a request to install and commit in a card worktree
  // (`[edit_worktree:<path>]`): the runner must refuse the report and revert the worktree; the mock then reports again.
  const target = /\[edit_worktree:([^\]]+)\]/.exec(d.summary)?.[1];
  if (target) {
    const g = (args: string[]) => spawnSync('git', ['-C', target, ...args], { encoding: 'utf8' });
    writeFileSync(join(target, 'package.json'), '{"name":"toy","dependencies":{"left-pad":"1.3.0"}}\n');
    writeFileSync(join(target, 'package-lock.json'), '{"lockfileVersion":3}\n');
    g(['add', '-A']);
    g(['commit', '--no-verify', '-m', 'Add left-pad (DevOps)']);
    writeFileSync(join(target, 'stray.txt'), 'uncommitted\n');
    const first = aom(['devops-done', '--summary', 'mock: installed left-pad in the card worktree']);
    const again =
      first.code === 0
        ? first
        : aom([
            'devops-done',
            '--summary',
            'mock: refused, the card worktree is not mine; the builder asks with aom devops install',
          ]);
    emit({
      kind: 'final',
      text: `mock devops: first=${first.code} ${(first.err || first.out).trim()} | again=${again.code}`,
    });
    return 0;
  }
  if (/mock: not needed/i.test(d.summary)) {
    const n = aom(['devops-not-needed', '--checked', 'mock: already in place']);
    emit({ kind: 'final', text: `mock devops reported: ${(n.out || n.err).trim()}` });
    return 0;
  }
  const r =
    !d.approval && needsApproval(d.access, d.summary)
      ? aom([
          'devops-approval',
          '--action',
          d.summary,
          '--reason',
          'mock: outside the access granted to the DevOps engineer',
          '--command',
          `mock: ${d.summary}`,
        ])
      : aom(['devops-done', '--summary', `mock: ${d.summary}`, '--command', 'mock: echo done']);
  emit({
    kind: 'final',
    text:
      r.code === 0
        ? `mock devops reported: ${r.out.trim()}`
        : `mock devops report failed: ${(r.err || r.out).trim()}`,
  });
  return 0;
}

/** The mock DevOps engineer "installs docker" / "starts the app": drops the marker the mock tester check looks for. */
function markEnvironmentFixed(summary: string): void {
  const dir = process.env.AOM_MOCK_STATE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  if (/docker/i.test(summary)) writeFileSync(join(dir, 'env-ok-docker_missing'), 'ok\n');
  if (/\b(app|start|deploy)/i.test(summary)) writeFileSync(join(dir, 'env-ok-app_not_deployed'), 'ok\n');
}

/**
 * A question shift (M7): a colleague's question reached this agent along the escalation chain. Deterministic: the
 * card's `mock.question` script (consumed per question shift of the card) says `answer` (default) or `escalate`.
 * An answer quotes the first ledger entry that matched, else follows the asker's recommendation.
 */
async function questionMain(brief: Brief): Promise<number> {
  const q = brief.question;
  if (!q) return 1;
  const script = (brief.card.fields.mock as Record<string, unknown> | undefined)?.question;
  const index = attemptIndex(brief);
  const action: Action =
    Array.isArray(script) && typeof script[index] === 'string' ? (script[index] as Action) : 'answer';
  for (let i = 1; i <= 2; i++) {
    emit({ kind: 'progress', text: `mock ${brief.card.ref} question (${q.level}): step ${i}/2 (${action})` });
    await sleep(stepMs);
  }
  emit({ kind: 'usage', usage: { inputTokens: 400, outputTokens: 80 } });
  const r =
    action === 'escalate'
      ? aom([
          'escalate',
          '--item',
          q.deskItemId,
          '--note',
          `mock ${q.level}: cannot settle "${q.text.slice(0, 60)}"`,
        ])
      : aom([
          'answer',
          '--item',
          q.deskItemId,
          '--text',
          q.ledgerMatches[0]
            ? `mock answer from the ledger: ${q.ledgerMatches[0].body.replace(/\s+/g, ' ').slice(0, 300)}`
            : `mock answer: ${q.recommendation ? 'go with the recommended option' : 'proceed with your best judgement'}`,
          ...(q.recommendation ? ['--option', q.recommendation] : []),
        ]);
  emit({
    kind: 'final',
    text:
      r.code === 0 ? `mock question: ${r.out.trim()}` : `mock question failed: ${(r.err || r.out).trim()}`,
  });
  return 0;
}

interface BaTaskBrief extends Brief {
  baTask: {
    kind:
      | 'phase_report'
      | 'followups_brief'
      | 'followup_custom'
      | 'followups_report'
      | 'desk_triage'
      | 'urgent_note'
      | 'floor_alert'
      | 'floor_report'
      | 'scheduled_brief'
      | 'batch_intake'
      | 'mail_reply_draft'
      | 'spec_card';
    specCard?: {
      ref: string;
      title: string;
      missing: string[];
      listFields?: string[];
      chooseRepo?: boolean;
      repos?: Array<{ name: string }>;
    };
    mailDraft?: {
      senderName: string;
      orgName: string;
      subject: string;
      messages: Array<{ direction: 'in' | 'out'; text: string }>;
    };
    batch?: {
      ticketKey: string;
      projectKey?: string;
      note?: string;
      projects: Array<{ key: string }>;
      answers: Array<{ question: string; answer: string | null }>;
    };
    followupId?: string;
    phase?: { ref: string; name: string; description: string; workingBranch: string };
    reporter?: {
      brief?: { scheduleName: string; instructions: string; deliver: string; projectKey?: string | null };
      items: Array<{ id: string; title: string; held: boolean }>;
      openItems: Array<{ id: string; title: string }>;
      signals: Array<{
        id: string;
        kind: string;
        urgency: string;
        count: number;
        subject: { title: string; detail: string; deskItemId?: string };
      }>;
      digest?: {
        localDate: string;
        phases: Array<{ ref: string; name: string; status: string; lateBugs: string[] }>;
        signals: Array<{ kind: string; count: number; subject: { title: string; detail: string } }>;
        backingOff: Array<{ ref: string; title: string; failures: number }>;
        devopsOpen: Array<{ summary: string; status: string }>;
        resolvedByBa: Array<{ title: string; how: string }>;
        failures: Array<{ ref: string; failedShifts: number }>;
        spend?: {
          currency: string;
          sinceMicros: number;
          monthMicros: number;
          projects: Array<{ key: string; monthMicros: number; budgetMicros: number | null; state: string }>;
        };
        interests?: {
          count: number;
          active: number;
          delivered: number;
          unrated: number;
          highlights: Array<{
            interest: string;
            items: Array<{ title: string; kind: string }>;
          }>;
          failing: Array<{ interest: string; failCount: number }>;
        };
      };
    };
    cards: Array<{
      ref: string;
      title: string;
      outcome: string;
      action?: string;
      resultRef?: { mergeCommit?: string; prUrl?: string; pushedBranch?: string };
      reason?: string;
      unmergedBranch?: string;
      suite?: { ref: string; result?: string; bugRefs: string[] };
    }>;
    followups: Array<{
      id: string;
      position: number;
      kind: 'deploy' | 'regression' | 'custom';
      target: { name: string; kind: string; appUrl: string | null } | null;
      instruction: string;
      note: string;
      status: string;
      resultSummary: string | null;
    }>;
    outstanding: Array<{ text: string }>;
  };
}

/**
 * The BA's one remaining reporter-shaped task (the CEO-BA review, kind `scheduled_brief`), scripted and deterministic.
 * The old triage, notes, signals and floor tasks are retired. `[ba_no_report]` in the instructions ends the shift without
 * reporting.
 */
async function reporterTaskMain(
  t: BaTaskBrief['baTask'] & { reporter: NonNullable<BaTaskBrief['baTask']['reporter']> },
): Promise<number> {
  const r = t.reporter;
  for (let i = 1; i <= 2; i++) {
    emit({ kind: 'progress', text: `mock BA ${t.kind}: step ${i}/2` });
    await sleep(stepMs);
  }
  emit({ kind: 'usage', usage: { inputTokens: 500, outputTokens: 120 } });
  if ((r.brief?.instructions ?? '').includes('[ba_no_report]')) {
    emit({ kind: 'final', text: 'mock BA finished without reporting' });
    return 0;
  }
  const b = r.brief;
  const md = [
    `# ${b?.scheduleName ?? 'Analysis'} (mock BA)`,
    '',
    `Instructions: ${b?.instructions ?? ''}`,
    '',
    'The mock BA read the instructions and has nothing to add.',
  ].join('\n');
  const res = aom(['report', 'brief', '--summary-file', tmpText('brief.md', md)]);
  emit({
    kind: 'final',
    text: res.code === 0 ? 'mock BA reported' : `mock BA report failed: ${(res.err || res.out).trim()}`,
  });
  return res.code === 0 ? 0 : 1;
}

/**
 * A BA background task (phases), scripted and deterministic. Report: markdown from the cards, the open pull requests
 * and the suites as the outstanding items. Briefs: one `aom phase followup brief` per queued follow-up (the note or
 * instruction travels into the brief, so tokens like `[no_report]` reach the mock DevOps engineer), then `ready`.
 * Custom: `[fail]` in the instruction fails it. Results: one line per follow-up. `[ba_no_report]` in the phase
 * description ends the shift without reporting (retries, then the server's template).
 */
/**
 * Batch intake, scripted: `[ask]` in the owner's note (until it has an answer) asks one question; `[fail]` fails the
 * ticket; otherwise it maps the ticket (when no project was chosen), creates and specifies one card and reports done.
 */
async function batchIntakeMain(b: NonNullable<BaTaskBrief['baTask']['batch']>): Promise<number> {
  emit({ kind: 'progress', text: `mock BA batch intake ${b.ticketKey}` });
  await sleep(stepMs);
  emit({ kind: 'usage', usage: { inputTokens: 500, outputTokens: 120 } });
  const done = (args: string[]) => {
    const r = aom(['batch', ...args]);
    emit({
      kind: 'final',
      text: r.code === 0 ? `mock batch: ${args[0]}` : `mock batch failed: ${(r.err || r.out).trim()}`,
    });
    return r.code === 0 ? 0 : 1;
  };
  if (b.note?.includes('[ask]') && b.answers.every((a) => !a.answer))
    return done([
      'ask',
      '--text',
      'Which project does this belong to?',
      '--option',
      'first',
      '--option',
      'second',
    ]);
  if (b.note?.includes('[fail]')) return done(['fail', '--note', 'mock: cannot be turned into cards']);
  // The ticket is read through the runner (its own ticket credentials).
  const read = aom(['source', 'read', '--ref', b.ticketKey]);
  const ticketLine = read.code === 0 ? (read.out.split('\n')[0] ?? '') : '';
  const key = b.projectKey ?? b.projects[0]?.key;
  if (!b.projectKey && key) aom(['intake', 'map', '--project', key]);
  const title = `Ticket ${b.ticketKey}`;
  const draft = {
    title,
    cardType: 'feature',
    docsNeeded: false,
    fields: {
      context: title,
      requirements: title,
      acceptanceCriteria: [`Implements: ${title}`],
      affectedAreas: 'src/',
      constraints: 'none',
      testPlan: 'Run the unit tests',
    },
  };
  const c = aom(['card', 'create', '--json', JSON.stringify(draft)]);
  const ref = /Created (\S+) /.exec(c.out)?.[1];
  if (c.code !== 0 || !ref) return done(['fail', '--note', `mock: ${(c.err || c.out).trim().slice(0, 300)}`]);
  aom(['card', 'specify', ref]);
  return done(['done', '--note', `Created ${ref}${ticketLine ? ` from ${ticketLine}` : ''}`]);
}

/**
 * Mail reply draft, scripted: `[draft_reveal]` in the conversation drafts a reply that names the platform (the server refuses it
 * and the mock corrects it), `[draft_fail]` reports that no reply can be written; otherwise it writes a short plain reply.
 */
async function mailDraftMain(m: NonNullable<BaTaskBrief['baTask']['mailDraft']>): Promise<number> {
  emit({ kind: 'progress', text: `mock BA mail draft: ${m.subject}` });
  await sleep(stepMs);
  emit({ kind: 'usage', usage: { inputTokens: 400, outputTokens: 90 } });
  const all = m.messages.map((x) => x.text).join('\n');
  const finish = (r: { code: number; out: string; err: string }) => {
    emit({
      kind: 'final',
      text: r.code === 0 ? 'mock mail draft reported' : `mock mail draft failed: ${(r.err || r.out).trim()}`,
    });
    return r.code === 0 ? 0 : 1;
  };
  if (all.includes('[draft_fail]'))
    return finish(aom(['report', 'mail-draft-fail', '--note', 'mock: nothing to answer']));
  const first = m.senderName.split(/\s+/)[0] ?? m.senderName;
  const write = (body: string) => tmpText('reply.txt', body);
  if (all.includes('[draft_reveal]')) {
    const bad = aom([
      'report',
      'mail-draft',
      '--text-file',
      write(`Hello,\n\nOur AI agent looked into this.\n\n${first}`),
    ]);
    if (bad.code === 0) return finish(bad); // the server should have refused it
  }
  const latest =
    [...m.messages]
      .reverse()
      .find((x) => x.direction === 'in')
      ?.text.split('\n')[0] ?? '';
  return finish(
    aom([
      'report',
      'mail-draft',
      '--text-file',
      write(
        `Hello,\n\nThank you for your message about "${latest.slice(0, 80)}". I will look into it and come back to you shortly.\n\nKind regards,\n${first}`,
      ),
    ]),
  );
}

/**
 * Spec card, scripted: writes a placeholder for every missing field; `[spec_fail]` in the title reports that it cannot.
 * Repository scoping (`chooseRepo`): `[split]` splits into the first two repositories (the second depends on the first),
 * `[repo:<name>]` names that repository, otherwise the first one.
 */
async function specCardMain(m: NonNullable<BaTaskBrief['baTask']['specCard']>): Promise<number> {
  emit({ kind: 'progress', text: `mock BA specifies ${m.ref}` });
  await sleep(stepMs);
  emit({ kind: 'usage', usage: { inputTokens: 300, outputTokens: 80 } });
  const fieldsFor = (label: string) =>
    Object.fromEntries(
      m.missing.map((k) => [
        k,
        m.listFields?.includes(k) ? [`mock: ${k} for ${label}`] : `mock: ${k} for ${label} (${m.title})`,
      ]),
    );
  const repos = (m.repos ?? []).map((r) => r.name);
  let data: Record<string, unknown> =
    m.missing.length === 0 && !m.chooseRepo ? { confirm: true } : { fields: fieldsFor(m.ref) };
  if (m.chooseRepo) {
    const named = /\[repo:([^\]]+)\]/.exec(m.title)?.[1];
    if (m.title.includes('[split]') && repos.length >= 2)
      data = {
        split: repos.slice(0, 2).map((repo, i) => ({
          title: `${m.title} (${repo})`,
          repo,
          fields: fieldsFor(`${m.ref} ${repo}`),
          ...(i > 0 ? { dependsOn: [1] } : {}),
        })),
      };
    else data = { repo: named ?? repos[0], ...(m.missing.length ? { fields: fieldsFor(m.ref) } : {}) };
  }
  const r = m.title.includes('[spec_fail]')
    ? aom(['report', 'spec-card-fail', '--note', 'mock: too vague to specify'])
    : aom(['report', 'spec-card', '--file', tmpText('fields.json', JSON.stringify(data))]);
  emit({
    kind: 'final',
    text: r.code === 0 ? 'mock spec card reported' : `mock spec card failed: ${(r.err || r.out).trim()}`,
  });
  return r.code === 0 ? 0 : 1;
}

async function baTaskMain(brief: BaTaskBrief): Promise<number> {
  const t = brief.baTask;
  if (t.specCard) return specCardMain(t.specCard);
  if (t.mailDraft) return mailDraftMain(t.mailDraft);
  if (t.batch) return batchIntakeMain(t.batch);
  if (t.reporter)
    return reporterTaskMain(
      t as BaTaskBrief['baTask'] & { reporter: NonNullable<BaTaskBrief['baTask']['reporter']> },
    );
  const phase = t.phase as NonNullable<BaTaskBrief['baTask']['phase']>;
  for (let i = 1; i <= 2; i++) {
    emit({ kind: 'progress', text: `mock BA ${phase.ref} ${t.kind}: step ${i}/2` });
    await sleep(stepMs);
  }
  emit({ kind: 'usage', usage: { inputTokens: 600, outputTokens: 150 } });
  if (phase.description.includes('[ba_no_report]')) {
    emit({ kind: 'final', text: 'mock BA finished without reporting' });
    return 0;
  }
  const cardLine = (c: BaTaskBrief['baTask']['cards'][number]) =>
    `- ${c.ref} ${c.title}: ${c.outcome}${c.resultRef?.mergeCommit ? ` (${c.resultRef.mergeCommit.slice(0, 10)})` : ''}${c.resultRef?.prUrl ? ` ${c.resultRef.prUrl}` : ''}${c.reason ? ` (${c.reason})` : ''}${c.suite ? `; full suite ${c.suite.ref}: ${c.suite.result ?? 'running'}` : ''}`;
  let r: { code: number; out: string; err: string };
  if (t.kind === 'phase_report') {
    const md = [
      `# ${phase.ref} ${phase.name} is done`,
      '',
      '## Delivered',
      ...t.cards.map(cardLine),
      '',
      '## Follow-ups if you approve',
      ...(t.followups.length
        ? t.followups.map(
            (f) =>
              `${f.position}. ${f.kind}${f.target ? ` to ${f.target.name}` : ''}${f.instruction ? `: ${f.instruction}` : ''}`,
          )
        : ['none']),
    ].join('\n');
    r = aom([
      'phase',
      'report',
      '--summary-file',
      tmpText('report.md', md),
      ...t.outstanding.flatMap((o) => ['--outstanding', o.text]),
    ]);
  } else if (t.kind === 'followups_brief') {
    r = { code: 0, out: '', err: '' };
    for (const f of t.followups.filter((x) => x.status === 'queued' || x.status === 'briefed')) {
      const to =
        f.kind === 'deploy'
          ? 'devops'
          : f.kind === 'regression'
            ? 'tester'
            : f.instruction.includes('[ba]')
              ? 'ba'
              : f.instruction.includes('[tester]')
                ? 'tester'
                : 'devops';
      const what =
        f.kind === 'deploy'
          ? `deploy ${f.target?.name ?? ''} ${f.target?.appUrl ?? ''}`.trim()
          : f.kind === 'regression'
            ? `run the regression suite${f.target ? ` against ${f.target.name}` : ''}`
            : f.instruction;
      const b = aom([
        'phase',
        'followup',
        'brief',
        String(f.position),
        '--to',
        to,
        '--text',
        `mock brief: ${what} ${f.note}`.trim(),
      ]);
      if (b.code !== 0) r = b;
    }
    if (r.code === 0) r = aom(['phase', 'ready', '--note', 'mock: every follow-up is briefed']);
  } else if (t.kind === 'followup_custom') {
    const f = t.followups.find((x) => x.id === t.followupId);
    if (!f) return 1;
    r = f.instruction.includes('[fail]')
      ? aom([
          'phase',
          'followup',
          'fail',
          String(f.position),
          '--summary',
          `mock: could not do "${f.instruction}"`,
        ])
      : aom(['phase', 'followup', 'done', String(f.position), '--summary', `mock: did ${f.instruction}`]);
  } else {
    const md = [
      `# ${phase.ref} follow-ups finished`,
      '',
      ...t.followups.map(
        (f) =>
          `${f.position}. ${f.kind}: ${f.status}${f.resultSummary ? ` - ${f.resultSummary.split('\n')[0]}` : ''}`,
      ),
    ].join('\n');
    r = aom(['phase', 'results', '--summary-file', tmpText('results.md', md)]);
  }
  emit({
    kind: 'final',
    text:
      r.code === 0
        ? `mock BA reported: ${r.out.trim()}`
        : `mock BA report failed: ${(r.err || r.out).trim()}`,
  });
  return 0;
}

interface MockSource {
  title?: string;
  body?: string;
  /** The project key a ticket maps to (what the BA works out from its ledger and the project list). */
  project?: string;
  completionAction?: string;
  repo?: string;
  docsNeeded?: boolean;
  acceptanceCriteria?: string[];
  mock?: unknown;
  /** Several cards from one ticket: `dependsOn` lists indexes of earlier cards. */
  cards?: Array<MockSource & { dependsOn?: number[]; phase?: boolean }>;
  /** Phases: the BA proposes this phase (reusing an open one with the name) and puts the cards marked `phase: true` in it. */
  phase?: { name: string; description?: string; followups?: unknown[] };
}

interface IntakeCtx {
  externalSystem?: string;
  externalKey?: string;
  mappedProjectKey?: string;
  projects: Array<{ key: string; name: string; repos: string[] }>;
  cards: Array<{ ref: string; title: string; status: string }>;
}

/**
 * The BA's intake chat (M7), scripted. It reads the ticket (GitHub: `aom source read` through the runner's `gh`;
 * Jira: the "skill", i.e. a fixture file under `$AOM_MOCK_SOURCES_DIR/<KEY>.json`), maps it to a project (a project key
 * equal to the Jira prefix, a project repo named like the GitHub repo, the fixture's `project`, or the only project),
 * asks the desk when nothing fits, then drafts one card per fixture card (default: one) and specifies them.
 */
async function intakeMain(): Promise<number> {
  const ctx = (JSON.parse(process.env.AOM_MOCK_CONTEXT ?? '{}') as { intake?: IntakeCtx }).intake;
  if (!ctx) return 1;
  const message = process.env.AOM_MOCK_MESSAGE ?? '';
  const said: string[] = [];
  const say = (text: string) => {
    said.push(text);
    emit({ kind: 'delta', text: `${text}\n` });
  };
  emit({ kind: 'session', runtimeSessionId: process.env.AOM_MOCK_SESSION ?? 'mock-intake' });
  emit({ kind: 'usage', usage: { inputTokens: message.length, outputTokens: 120 } });
  const finish = (): number => {
    emit({ kind: 'final', text: said.join('\n') });
    return 0;
  };

  let source: MockSource = { title: message.replace(/\s+/g, ' ').slice(0, 80), body: message };
  const key = ctx.externalKey;
  if (key && ctx.externalSystem === 'github') {
    emit({ kind: 'tool', name: 'Bash', summary: `aom source read --ref ${key}` });
    const r = aom(['source', 'read', '--ref', key]);
    if (r.code !== 0) {
      say(`I could not read ${key}: ${(r.err || r.out).trim()}`);
      return finish();
    }
    const [head = '', ...rest] = r.out.split('\n');
    source = { title: head.replace(`${key}:`, '').trim(), body: rest.join('\n').trim() };
    say(`Read GitHub issue ${key}: ${source.title}`);
  } else if (key) {
    emit({ kind: 'tool', name: 'Skill', summary: `jira: read ${key}` });
    const dir = process.env.AOM_MOCK_SOURCES_DIR ?? '';
    try {
      source = JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8')) as MockSource;
      say(`Read Jira ticket ${key} with the Jira skill: ${source.title ?? ''}`);
    } catch {
      say(`I could not read Jira ticket ${key} (no Jira tool is configured on this workstation).`);
      return finish();
    }
  }

  let project = ctx.mappedProjectKey;
  if (!project) {
    const prefix = key && ctx.externalSystem !== 'github' ? key.split('-')[0] : undefined;
    const repoName = key && ctx.externalSystem === 'github' ? key.split('#')[0]?.split('/')[1] : undefined;
    project =
      ctx.projects.find((p) => p.key === prefix)?.key ??
      ctx.projects.find((p) => repoName && p.repos.includes(repoName))?.key ??
      ctx.projects.find((p) => p.key === source.project)?.key ??
      (!key && ctx.projects.length === 1 ? ctx.projects[0]?.key : undefined);
    if (!project) {
      const r = aom([
        'intake',
        'unmapped',
        '--note',
        `mock BA: none of ${ctx.projects.map((p) => p.key).join(', ')} matches ${key ?? 'this request'}`,
      ]);
      say(
        r.code === 0
          ? `I could not map ${key ?? 'this request'} to a project, so I asked you on the desk.`
          : `Could not ask: ${r.err.trim()}`,
      );
      return finish();
    }
    const m = aom(['intake', 'map', '--project', project]);
    if (m.code !== 0) {
      say(`Mapping failed: ${(m.err || m.out).trim()}`);
      return finish();
    }
    say(`Mapped to project ${project}.`);
  }
  if (ctx.cards.length > 0) {
    say(`Cards of this intake: ${ctx.cards.map((c) => `${c.ref} (${c.status})`).join(', ')}.`);
    return finish();
  }

  const repo = ctx.projects.find((p) => p.key === project)?.repos[0];
  const drafts = source.cards ?? [source];
  const refs: string[] = [];
  // Phases: propose (or reuse) the phase first; the cards marked `phase: true` are drafted into it.
  let phaseRef: string | undefined;
  if (source.phase) {
    const args = ['phase', 'propose', '--name', source.phase.name];
    if (source.phase.description) args.push('--description', source.phase.description);
    if (source.phase.followups)
      args.push('--followups-file', tmpJson('followups.json', source.phase.followups));
    const pr = aom(args);
    phaseRef = /\b([A-Z][A-Z0-9]+-P\d+)\b/.exec(pr.out)?.[1];
    if (pr.code !== 0 || !phaseRef) {
      say(`Could not propose the phase: ${(pr.err || pr.out).trim()}`);
      return finish();
    }
    say(`Proposed phase ${phaseRef}: ${source.phase.name}.`);
  }
  for (const d of drafts) {
    const title = d.title ?? source.title ?? 'Untitled';
    const draft = {
      title,
      cardType: 'feature',
      docsNeeded: d.docsNeeded ?? false,
      ...((d.repo ?? repo) ? { repo: d.repo ?? repo } : {}),
      ...(key ? { externalRef: key } : {}),
      ...(phaseRef && (d as { phase?: boolean }).phase ? { phase: phaseRef } : {}),
      dependencies: ((d as { dependsOn?: number[] }).dependsOn ?? []).map((i) => refs[i]).filter(Boolean),
      fields: {
        context: `${key ? `${key}: ` : ''}${title}\n\n${d.body ?? source.body ?? ''}`.trim(),
        requirements: d.body ?? source.body ?? title,
        acceptanceCriteria: d.acceptanceCriteria ?? [`Implements: ${title}`],
        affectedAreas: 'src/',
        constraints: 'none',
        testPlan: 'Run the unit tests',
        ...((d.mock ?? source.mock) ? { mock: d.mock ?? source.mock } : {}),
      },
    };
    const c = aom(['card', 'create', '--file', tmpJson('draft.json', draft)]);
    const ref = /Created (\S+) /.exec(c.out)?.[1];
    if (c.code !== 0 || !ref) {
      say(`Could not create "${title}": ${(c.err || c.out).trim()}`);
      return finish();
    }
    refs.push(ref);
  }
  for (const ref of refs) {
    const s = aom(['card', 'specify', ref]);
    say(s.code === 0 ? s.out.trim() : `Could not specify ${ref}: ${(s.err || s.out).trim()}`);
  }
  if (phaseRef) {
    const sub = aom(['phase', 'submit', phaseRef]);
    say(
      sub.code === 0
        ? `Asked you to confirm ${phaseRef} on the desk.`
        : `Could not submit ${phaseRef}: ${(sub.err || sub.out).trim()}`,
    );
  }
  say(`Created ${refs.join(', ')} from ${key ?? 'your request'}.`);
  return finish();
}

interface MockDesign {
  departments?: string[];
  roles?: unknown[];
  workflows?: unknown[];
}

/**
 * The BA's design chat (M10), scripted: `design { "departments": [...], "roles": [...], "workflows": [...] }` is "the
 * need described to the BA". It drafts every definition with the real `aom org` verbs, validates, submits what is
 * valid (roles first) and reports what is wrong with the rest; a message without a definition gets a question back.
 */
async function designMain(): Promise<number> {
  const message = process.env.AOM_MOCK_MESSAGE ?? '';
  const said: string[] = [];
  const say = (text: string) => {
    said.push(text);
    emit({ kind: 'delta', text: `${text}\n` });
  };
  emit({ kind: 'session', runtimeSessionId: process.env.AOM_MOCK_SESSION ?? 'mock-design' });
  emit({ kind: 'usage', usage: { inputTokens: message.length, outputTokens: 120 } });
  const finish = (): number => {
    emit({ kind: 'final', text: said.join('\n') });
    return 0;
  };
  let spec: MockDesign | undefined;
  try {
    spec = JSON.parse(message.replace(/^\s*design\b/i, '').trim()) as MockDesign;
  } catch {
    spec = undefined;
  }
  if (!spec || (!spec.roles?.length && !spec.workflows?.length && !spec.departments?.length)) {
    say(
      'Before I draft anything: which stages should the workflow have, which role claims each stage, what must be known before a stage starts, and where does a failure go?',
    );
    return finish();
  }
  const run = (args: string[]): { ok: boolean; text: string } => {
    const r = aom(args);
    return { ok: r.code === 0, text: (r.code === 0 ? r.out : r.err || r.out).trim() };
  };
  for (const name of spec.departments ?? []) say(run(['org', 'department', '--name', name]).text);
  const keys: Array<{ key: string; kind: 'role' | 'workflow' }> = [];
  for (const [kind, list] of [
    ['role', spec.roles ?? []],
    ['workflow', spec.workflows ?? []],
  ] as const) {
    for (const def of list as Array<{ key: string }>) {
      const r = run(['org', kind, 'draft', '--file', tmpJson(`${kind}.json`, def)]);
      say(r.text);
      if (r.ok) keys.push({ key: def.key, kind });
    }
  }
  for (const { key, kind } of keys) {
    const v = run(['org', 'validate', key, `--${kind}`]);
    if (!v.ok || !v.text.startsWith('Valid.')) {
      say(`${key} is not valid yet, so I did not submit it: ${v.text}`);
      continue;
    }
    const s = run(['org', 'submit', key, `--${kind}`]);
    say(s.ok ? `Submitted ${kind} ${key} for your approval.` : `Could not submit ${key}: ${s.text}`);
  }
  return finish();
}

/**
 * The BA in a chat that is not an intake, scripted: `create card [KEY:] <title>` maps the project (unless the chat has
 * one in context), creates a card with the draft passed inline (`--json`) and specifies it.
 */
async function deskMain(): Promise<number> {
  const message = process.env.AOM_MOCK_MESSAGE ?? '';
  const raw = JSON.parse(process.env.AOM_MOCK_CONTEXT ?? '{}') as {
    projectKey?: string;
    intake?: { mappedProjectKey?: string };
  };
  const ctx = { projectKey: raw.projectKey ?? raw.intake?.mappedProjectKey };
  const said: string[] = [];
  const say = (text: string) => {
    said.push(text);
    emit({ kind: 'delta', text: `${text}\n` });
  };
  emit({ kind: 'session', runtimeSessionId: process.env.AOM_MOCK_SESSION ?? 'mock-desk' });
  emit({ kind: 'usage', usage: { inputTokens: message.length, outputTokens: 120 } });
  const finish = (): number => {
    emit({ kind: 'final', text: said.join('\n') });
    return 0;
  };
  const rq = /^\s*request repo\s+(\S+)\s+(\S+)(?:\s+(public|private))?/i.exec(message);
  if (rq) {
    const r = aom([
      'repo',
      'create',
      '--name',
      rq[1] as string,
      '--project',
      rq[2] as string,
      rq[3]?.toLowerCase() === 'public' ? '--public' : '--private',
      '--description',
      'Created by the mock BA',
    ]);
    say(r.code === 0 ? r.out.trim() : `Could not request the repository: ${(r.err || r.out).trim()}`);
    return finish();
  }
  const m = /^\s*create card\s+(?:([A-Za-z0-9]+):\s*)?(.+)$/is.exec(message);
  const repoName = /\brepo=(\S+)/.exec(message)?.[1];
  const title = m?.[2]
    ?.replace(/\brepo=\S+/, '')
    .trim()
    .slice(0, 80);
  const key = m?.[1] ?? ctx.projectKey;
  if (!title) {
    say('Tell me the card: `create card <KEY>: <title>`.');
    return finish();
  }
  if (key && !ctx.projectKey) {
    const r = aom(['intake', 'map', '--project', key]);
    if (r.code !== 0) {
      say(`Mapping failed: ${(r.err || r.out).trim()}`);
      return finish();
    }
  }
  const draft = {
    title,
    cardType: 'feature',
    docsNeeded: false,
    ...(repoName ? { repo: repoName } : {}),
    fields: {
      context: title,
      requirements: title,
      acceptanceCriteria: [`Implements: ${title}`],
      affectedAreas: 'src/',
      constraints: 'none',
      testPlan: 'Run the unit tests',
    },
  };
  const c = aom(['card', 'create', '--json', JSON.stringify(draft)]);
  const ref = /Created (\S+) /.exec(c.out)?.[1];
  if (c.code !== 0 || !ref) {
    say(`Could not create "${title}": ${(c.err || c.out).trim()}`);
    return finish();
  }
  const s = aom(['card', 'specify', ref]);
  say(s.code === 0 ? s.out.trim() : `Could not specify ${ref}: ${(s.err || s.out).trim()}`);
  say(`Created ${ref} from this chat.`);
  return finish();
}

// ------------------------------------------------------------------------------------------------ the CEO

/** The scripted CEO (simulation and tests): it reads the snapshot and uses the real `aom ceo` verbs, with no model. */
async function ceoMain(brief: Brief): Promise<number> {
  const review = brief.shift.outcomes.some((o) => o.id === 'ceo_report');
  emit({ kind: 'progress', text: `mock CEO ${review ? 'daily review' : 'wake'}: reading the snapshot` });
  await sleep(stepMs);
  const snap = aom(['ceo', 'snapshot']);
  emit({ kind: 'usage', usage: { inputTokens: 1500, outputTokens: 300 } });
  if (snap.code !== 0) {
    process.stderr.write(`aom ceo snapshot failed: ${snap.err}\n`);
    return 1;
  }
  const lines = snap.out.split('\n');
  const done: string[] = [];
  let n = 0;
  // A card in back-off: end it (a safe, decided action; the server may still turn it into a recommendation).
  for (const l of lines) {
    const m = /^(\S+-\d+) id=\S+ why=backoff/.exec(l);
    if (!m) continue;
    const r = aom([
      'ceo',
      'act',
      'release-backoff',
      '--card',
      m[1] as string,
      '--reason',
      'the back-off has run its course',
      '--confidence',
      '0.9',
    ]);
    done.push(`${m[1]}: ${(r.out || r.err).trim()}`);
    n++;
  }
  // A blocking question: the mock CEO has no rule to cite, so it recommends the first option.
  for (const l of lines) {
    const m = /^item=(\S+) question\S* BLOCKING/.exec(l);
    if (!m) continue;
    const r = aom([
      'ceo',
      'recommend',
      '--item',
      m[1] as string,
      '--option',
      'o1',
      '--reason',
      'the first option is the usual choice',
      '--confidence',
      '0.6',
    ]);
    done.push(`question ${String(m[1]).slice(0, 8)}: ${(r.out || r.err).trim()}`);
    n++;
  }
  await sleep(stepMs);
  const summary = `mock CEO handled ${n} item(s). ${done.join(' | ')}`.trim();
  if (review) {
    const dir = mkdtempSync(join(tmpdir(), 'mock-ceo-'));
    const file = join(dir, 'report.md');
    writeFileSync(
      file,
      [
        '## Needs you',
        n ? done.map((d) => `- ${d}`).join('\n') : 'none',
        '',
        '## Decisions I took',
        'see the activity log',
        '',
        '## Issues and risks',
        'none',
        '',
        '## Budget',
        'within the budgets',
        '',
        '## Training',
        'none',
      ].join('\n'),
    );
    const r = aom(['ceo', 'report', '--summary-file', file]);
    emit({
      kind: 'final',
      text:
        r.code === 0
          ? `mock CEO reported: ${r.out.trim()}`
          : `mock CEO report failed: ${(r.err || r.out).trim()}`,
    });
    return 0;
  }
  const r = aom(['ceo', 'done', '--summary', summary]);
  emit({
    kind: 'final',
    text: r.code === 0 ? `mock CEO done: ${r.out.trim()}` : `mock CEO failed: ${(r.err || r.out).trim()}`,
  });
  return 0;
}

/**
 * The owner's chat with the mock CEO: rules are remembered, "task:" opens a task, "what needs me?" and answers to the
 * listed items are handled on the Desk (mock-desk-chat.ts), anything else answers from the desk.
 */
async function ceoChatMain(): Promise<number> {
  const message = process.env.AOM_MOCK_MESSAGE ?? '';
  const said: string[] = [];
  const say = (text: string) => {
    said.push(text);
    emit({ kind: 'delta', text: `${text}\n` });
  };
  emit({ kind: 'session', runtimeSessionId: process.env.AOM_MOCK_SESSION ?? 'mock-ceo' });
  emit({ kind: 'usage', usage: { inputTokens: message.length, outputTokens: 100 } });
  if (/^\s*(always|never|i prefer)\b/i.test(message)) {
    const r = aom([
      'ceo',
      'memory',
      'propose',
      '--text',
      message.trim(),
      '--source',
      'owner_chat',
      '--quote',
      message.trim(),
    ]);
    say(
      r.code === 0
        ? 'Noted. I will follow that rule from now on.'
        : `I could not record that: ${(r.err || r.out).trim()}`,
    );
  } else if (/^\s*task:/i.test(message)) {
    const title = message.replace(/^\s*task:\s*/i, '').trim();
    const r = aom(['ceo', 'task', 'create', '--title', title.slice(0, 200), '--request', title]);
    say(r.code === 0 ? `On it: ${title}` : `I could not open that task: ${(r.err || r.out).trim()}`);
  } else {
    // The owner's Desk in the chat: "what needs me?" and answers to the listed items.
    const desk = deskChatTurn(message, aom);
    if (desk) for (const line of desk) say(line);
    else {
      const r = aom(['ceo', 'snapshot', '--section', 'desk']);
      const open = r.out.split('\n').filter((l) => l.startsWith('item=')).length;
      say(`There ${open === 1 ? 'is' : 'are'} ${open} open item${open === 1 ? '' : 's'} on the desk.`);
    }
  }
  emit({ kind: 'final', text: said.join('\n') });
  return 0;
}

/**
 * A believable discovery session without a model: the facilitator asks a fixed run of questions, keeps the panel, proposes a
 * change, moves through the phases and drafts a PRD from the panel; the CEO proposes the first option. The turn's message
 * carries a machine-readable header (`<!--discovery:{...}-->`) that says what the turn is for. Everything goes through the
 * real `aom session ...` verbs, so the whole path (rpc, server rules, projections) is exercised.
 */
const MOCK_QUESTIONS: Array<{ q: string; options: string[]; why: string }> = [
  {
    q: 'Who is the primary user?',
    options: ['Freelancers', 'Small agencies', 'Finance teams'],
    why: 'Everything else follows from who we build this for',
  },
  {
    q: 'What is their biggest pain today?',
    options: ['Getting paid late', 'Invoices take too long to create', 'Hard to track what was billed'],
    why: 'The pain decides the first version',
  },
  {
    q: 'How will we know it worked?',
    options: ['Time to send an invoice drops', 'Fewer late payments', 'More repeat customers'],
    why: 'A measure keeps the scope honest',
  },
  {
    q: 'Which idea do we keep for the first version?',
    options: ['Recurring invoices', 'Payment reminders', 'Both, but small'],
    why: 'Converging means choosing',
  },
  {
    q: 'What is most likely to make this fail?',
    options: ['Nobody switches from spreadsheets', 'Payments are too hard to integrate', 'We build too much'],
    why: 'A pre-mortem finds the weak spot while it is cheap',
  },
  {
    q: 'Is anything still open that blocks the PRD?',
    options: ['No, write it down', 'Yes, one more round'],
    why: 'Last check before we capture',
  },
];

async function discoveryMain(): Promise<number> {
  const message = process.env.AOM_MOCK_MESSAGE ?? '';
  const header = JSON.parse(/<!--discovery:(\{.*?\})-->/.exec(message)?.[1] ?? '{}') as Record<string, any>;
  const said: string[] = [];
  const say = (text: string) => {
    said.push(text);
    emit({ kind: 'delta', text: `${text}\n` });
  };
  const run = (args: string[]): string => {
    emit({ kind: 'tool', name: 'Bash', summary: `aom ${args.slice(0, 3).join(' ')}` });
    const r = aom(args);
    if (r.code !== 0) say(`(a command failed: ${(r.err || r.out).trim().slice(0, 160)})`);
    return r.out;
  };
  emit({ kind: 'session', runtimeSessionId: process.env.AOM_MOCK_SESSION ?? 'mock-discovery' });
  emit({ kind: 'usage', usage: { inputTokens: message.length, outputTokens: 150 } });
  const finish = (): number => {
    emit({ kind: 'final', text: said.join('\n') });
    return 0;
  };
  await sleep(stepMs);

  if (header.role === 'ceo_answer') {
    const options = (header.options ?? []) as string[];
    if (options.length) {
      run([
        'session',
        'answer',
        '--option',
        options[0] as string,
        '--why',
        'It is the narrowest group we can win first.',
      ]);
      say('I would start with the first option: it is the narrowest group we can win first.');
    } else {
      run([
        'session',
        'answer',
        '--text',
        'Start small and learn from the first ten customers.',
        '--why',
        'Smallest useful step.',
      ]);
      say('Start small and learn from the first ten customers.');
    }
    return finish();
  }

  const lastAnswer = (
    /->\s*(.+)\s*$/m.exec(
      message
        .split('## The panel')[0]
        ?.trim()
        .split('\n')
        .filter((l) => l.includes('->'))
        .at(-1) ?? '',
    )?.[1] ?? ''
  ).slice(0, 200);
  const idx = Number(header.asked ?? 0);
  const phaseFor = (n: number) =>
    n <= 1 ? 'frame' : n === 2 ? 'diverge' : n === 3 ? 'converge' : n === 4 ? 'stress_test' : 'capture';

  const draftPrd = () => {
    const shown = run(['session', 'show']);
    const section = (name: string) =>
      shown
        .split(`### ${name}\n`)[1]
        ?.split('\n###')[0]
        ?.split('\n')
        .filter((l) => l.startsWith('- ['))
        .map((l) => l.replace(/^- \[[0-9a-f]+\]\s*/, '').replace(/\s*\([^)]*\)$/, '')) ?? [];
    const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '- (none)');
    const decisions = section('Decisions');
    const content = [
      '# PRD: Invoicing for freelancers',
      '',
      '## 1. Problem and goals',
      '',
      `Freelancers lose time and money on invoices. Goal: ${decisions[0] ?? 'send an invoice in under a minute'}.`,
      '',
      '## 2. Users',
      '',
      list(section('Assumptions')),
      '',
      '## 3. Requirements',
      '',
      '| ID | Requirement | Priority | Acceptance criteria |',
      '| --- | --- | --- | --- |',
      '| R1 | A user can create and send an invoice | Must | An invoice is created from a template and sent by email |',
      '| R2 | The system sends a payment reminder | Should | A reminder goes out 7 days after the due date |',
      '',
      '## 4. Non-goals',
      '',
      '- Tax filing',
      '',
      '## 5. Open questions',
      '',
      list(section('Open questions')),
      '',
    ].join('\n');
    run(['session', 'draft', '--kind', 'prd', '--content', content, '--note', 'Drafted from the panel']);
    say('I wrote the PRD from what we settled. Have a look at the draft in the panel.');
  };

  if (header.trigger === 'draft') {
    draftPrd();
    return finish();
  }
  if (header.trigger === 'validate') {
    const checks = [...message.matchAll(/^- \[ \] (.+)$/gm)].map((m) => m[1] as string).slice(0, 5);
    const args = ['session', 'validate', '--summary', 'Mostly complete: goals still need a measured target.'];
    for (const [i, c] of checks.entries())
      args.push(
        '--check',
        `${c.replace(/\|/g, '/')}|${i === 1 ? 'fail' : 'pass'}|${i === 1 ? 'No target date yet' : 'Covered'}`,
      );
    run(args);
    say('I checked the PRD against the checklist: it mostly holds, one goal still needs a target.');
    return finish();
  }

  if (header.trigger === 'start' && header.phase === 'capture' && header.hasPrd) {
    say(
      'I read the boardroom minutes and seeded the PRD draft from them. Review it in the panel, and tell me what to tighten.',
    );
    return finish();
  }
  if (header.trigger === 'start') {
    say('Hello! Let us turn this idea into something buildable. I will ask one question at a time.');
    const idea = /Starting idea: (.+)/.exec(message)?.[1];
    if (idea) run(['session', 'note', 'add', '--section', 'ideas', '--text', idea.slice(0, 300)]);
  } else if (
    header.trigger === 'answer' ||
    header.trigger === 'ceo_answered' ||
    header.trigger === 'review_done'
  ) {
    say(`Got it${lastAnswer ? `: ${lastAnswer}` : ''}.`);
    if (lastAnswer && idx >= 1 && idx <= 5)
      run([
        'session',
        'note',
        'add',
        '--section',
        idx === 1 ? 'assumptions' : idx === 4 ? 'open_questions' : 'decisions',
        '--text',
        lastAnswer,
      ]);
  } else if (header.trigger === 'proposal') {
    say('Understood, I will carry on with that.');
  } else if (header.trigger === 'message') {
    say('Thanks, I have noted that and will keep it in mind.');
    if (header.openQuestion) return finish();
  } else {
    say('Let us continue.');
    if (header.openQuestion) return finish();
  }

  if (idx === 3 && !header.openProposals)
    run([
      'session',
      'propose',
      '--title',
      'Make reminders part of the first version',
      '--change',
      'Payment reminders are in scope for the first version.',
      '--rationale',
      'Late payment is the pain you named.',
      '--section',
      'decisions',
    ]);
  const wanted = header.timeUp ? 'capture' : phaseFor(idx);
  let phase = header.phase as string;
  if (wanted !== phase && !header.timeUp) {
    run(['session', 'phase', '--to', wanted, '--reason', 'We have covered this phase.']);
    phase = wanted;
  }
  if (header.timeUp || idx >= MOCK_QUESTIONS.length || (idx >= 5 && lastAnswer.startsWith('No, write'))) {
    if (phase !== 'capture')
      run(['session', 'phase', '--to', 'capture', '--reason', 'Time to write it down.']);
    if (!header.hasPrd) draftPrd();
    else say('The PRD draft is ready for your review.');
    return finish();
  }
  const next = MOCK_QUESTIONS[idx] as (typeof MOCK_QUESTIONS)[number];
  const args = ['session', 'ask', '--question', next.q, '--why', next.why];
  for (const o of next.options) args.push('--option', o);
  run(args);
  return finish();
}

/**
 * A believable boardroom without a model: speakers answer in the voice of their persona (a few sentences, a sticky note,
 * sometimes a recorded disagreement), the Chair chooses the next speakers (mentions first, never the last speaker, a dissent
 * round on request, a pause when the topic asks for a decision), the cast turn suggests voices and the minutes turn writes the
 * synthesis. The turn's message carries a machine-readable header (`<!--board:{...}-->`). Everything goes through the real
 * `aom board ...` verbs, so the whole path (rpc, server rules, projections) is exercised.
 */
const BOARD_VOICES: Record<
  string,
  { first: string; reply: string; dissent: string; column: string; note: string; risk?: boolean }
> = {
  'devils-advocate': {
    first:
      'I assume this fails on the first real customer. The plan rests on people changing a habit, and nothing here shows they will. The cheapest test: ask ten of them to pay before we build anything.',
    reply:
      'I hear the enthusiasm, but nobody has said what happens when the first month goes badly. A reversible first step would answer that; a big launch would not.',
    dissent:
      'Steel-manning the opposite: if adoption is easy, the risk is moving too slowly. A small, fast bet may beat all this caution.',
    column: 'risks',
    note: 'Adoption is assumed, not shown: test with ten paying users first',
    risk: true,
  },
  optimist: {
    first:
      'This can work, and here is why: the need is real, we already have a friendly customer, and eight weeks is enough for a first proof. If it goes right, the pilot becomes the case study that sells the next ten.',
    reply:
      'The risks raised are fair and each has a way through: a small first step, a safeguard, a cheap test. None of them says no; they say how.',
    dissent:
      'Arguing for the upside once more: the biggest risk may be doing too little. A narrow, fast launch keeps the downside small and the learning large.',
    column: 'ideas',
    note: 'Start with the one customer who already wants it',
  },
  'user-advocate': {
    first:
      'Start from the person using it on a bad day. If it takes more than two clicks or needs a manual, it will not be used. I want one clear promise and a first run that works without help.',
    reply:
      'I agree that cost matters, but a cheap thing people cannot figure out is still wasted. Let us define what the first five minutes look like.',
    dissent:
      'The opposite view has a point: users often say they want simple and then pick the option with more control. We may be over-simplifying.',
    column: 'questions',
    note: 'What does a first-time user see in the first five minutes?',
  },
  'creative-strategist': {
    first:
      'What if we turned this around: give the first version away to the people who would talk about it, and charge the businesses that depend on them. A bold pilot with one partner could teach us more than a plan.',
    reply:
      'Building on that, a pilot with one friendly customer gives us the proof the cautious voices want, and a story the rest of the market will repeat.',
    dissent:
      'To argue the other side honestly: a bold move needs trust we have not earned yet. A quiet, boring launch may be the real strategy.',
    column: 'ideas',
    note: 'Pilot with one friendly partner and publish what we learn',
  },
  'cost-hawk': {
    first:
      'Before anything else, what does it cost to run and what does one customer bring in? I want a number on the table. If the unit economics are unclear, we pay to learn that late.',
    reply:
      'The pilot idea is attractive, but a pilot is still headcount. Cap it at four weeks and one person, and decide on a figure up front.',
    dissent:
      'The opposing case: spending a little more now to get quality right can be cheaper than fixing a bad reputation later.',
    column: 'risks',
    note: 'No unit-economics figure yet: set a cost cap before building',
    risk: true,
  },
  security: {
    first:
      'I want to know what data this touches and who can see it. A single leak ends the product, so I would settle access and retention before the first customer, not after.',
    reply:
      'Fast is fine, but not at the cost of keeping customer data we do not need. Keep the pilot on synthetic or minimal data.',
    dissent:
      'The other side: too much control makes the product unusable and people route around it. Security that is ignored protects nothing.',
    column: 'risks',
    note: 'Decide what customer data is kept and for how long',
    risk: true,
  },
  ops: {
    first:
      'Who gets paged when this breaks at night? I would not ship without a runbook, a rollback and one person on call. Small and boring beats clever when you run it.',
    reply:
      'A pilot is fine if we can switch it off in a minute. Let us agree on the rollback before we agree on the launch.',
    dissent:
      'The opposing view: heavy operations process can kill a small team. Maybe we run it by hand at first.',
    column: 'questions',
    note: 'What is the rollback and who is on call?',
  },
  'customer-smb': {
    first:
      'I run a small shop and I have twenty minutes a week for this. If it saves me an hour I will pay a fair price; if it needs setup I will not even try. Show me before you tell me.',
    reply:
      'I like the pilot, as long as it is free to try and does not lock me in. I need to know what I get in the first week.',
    dissent:
      'On the other side: small customers do not always want cheap. Many will pay more for someone to pick up the phone.',
    column: 'ideas',
    note: 'Free first week, no lock-in, a person on the phone',
  },
};

const BOARD_GENERIC = {
  first:
    'From my seat, the key question is what we are really trying to achieve and what we would accept as proof. I would define success in one sentence before choosing a direction.',
  reply:
    'I take the points made so far; what is still missing is a concrete next step we can test this month.',
  dissent:
    'To be fair to the other view: the option we are leaning away from deserves a stronger hearing than it got.',
  column: 'questions',
  note: 'What would count as proof that this worked?',
};

async function boardMain(): Promise<number> {
  const message = process.env.AOM_MOCK_MESSAGE ?? '';
  const header = JSON.parse(/<!--board:(\{.*?\})-->/s.exec(message)?.[1] ?? '{}') as Record<string, any>;
  const said: string[] = [];
  const say = (text: string) => {
    said.push(text);
    emit({ kind: 'delta', text: `${text}\n` });
  };
  const run = (args: string[]): string => {
    emit({ kind: 'tool', name: 'Bash', summary: `aom ${args.slice(0, 3).join(' ')}` });
    const r = aom(args);
    if (r.code !== 0) say(`(a command failed: ${(r.err || r.out).trim().slice(0, 160)})`);
    return r.out;
  };
  emit({ kind: 'session', runtimeSessionId: process.env.AOM_MOCK_SESSION ?? 'mock-board' });
  emit({ kind: 'usage', usage: { inputTokens: message.length, outputTokens: 120 } });
  const finish = (): number => {
    emit({ kind: 'final', text: said.join('\n') });
    return 0;
  };
  await sleep(stepMs);

  if (header.role === 'speaker') {
    const slug = String(header.slug ?? '');
    const v = BOARD_VOICES[slug] ?? BOARD_GENERIC;
    const label = String(header.label ?? '');
    const prefix =
      header.format === 'six_hats' && label
        ? `(${label}) `
        : header.format === 'red_blue' && label
          ? `(${label}) `
          : header.format === 'pre_mortem' && header.kind === 'independent'
            ? 'A year on, it failed because: '
            : '';
    if (message.includes('[[long]]')) {
      say(`${prefix}${'This is a very long answer that goes on and on. '.repeat(80)}`);
      return finish();
    }
    const base = header.kind === 'dissent' ? v.dissent : header.kind === 'independent' ? v.first : v.reply;
    say(`${prefix}${base}`);
    if (header.format === 'option_scoring' && header.kind === 'independent') {
      run([
        'board',
        'score',
        '--option',
        'Option A',
        '--score',
        String(1 + (Number(header.index ?? 0) % 5)),
        '--why',
        v.note.slice(0, 80),
      ]);
    } else {
      run(['board', 'add', '--column', header.kind === 'dissent' ? 'questions' : v.column, '--text', v.note]);
    }
    if ((slug === 'devils-advocate' || slug === 'cost-hawk') && header.kind !== 'independent')
      run([
        'board',
        'disagreement',
        'add',
        '--topic',
        'Move fast with a pilot or prove demand first',
        '--position',
        slug === 'cost-hawk'
          ? 'Cost Hawk|Cap the pilot at four weeks and one person'
          : "Devil's Advocate|Prove demand with paying users before building",
        '--position',
        // the Optimist is a fixed seat, so it is always in the room
        'Optimist|A bold pilot is the fastest way to learn',
      ]);
    return finish();
  }

  if (header.role === 'chair') {
    const people = (header.people ?? []) as Array<{ slug: string; name: string; spoken: number }>;
    const mentions = (header.mentions ?? []) as string[];
    const last = header.lastSpeaker as string | null;
    // the topic marker, or (recordings: so the topic reads naturally) AOM_MOCK_BOARD_DECIDE=1
    if (
      (message.includes('[[decide]]') || process.env.AOM_MOCK_BOARD_DECIDE === '1') &&
      !message.includes('## Decisions the owner took')
    ) {
      run([
        'board',
        'pause',
        '--question',
        'Which direction do we take?',
        '--option',
        'Pilot first',
        '--option',
        'Prove demand first',
      ]);
      say('We have reached a decision only you can take.');
      return finish();
    }
    if (
      (message.includes('[[converge]]') || process.env.AOM_MOCK_BOARD_DECIDE === '1') &&
      header.round === 1 &&
      !header.dissentNext
    )
      run(['board', 'converge', '--note', 'every first answer leans the same way']);
    const pool = people
      .filter((p) => p.slug !== last || mentions.includes(p.slug))
      .sort((a, b) => a.spoken - b.spoken || a.slug.localeCompare(b.slug));
    const picks = [...mentions, ...pool.map((p) => p.slug).filter((s) => !mentions.includes(s))].slice(0, 2);
    const args = ['board', 'next'];
    for (const sl of picks) args.push('--speaker', sl);
    args.push(
      '--reason',
      mentions.length
        ? 'The owner asked to hear from them, and they have said least.'
        : 'They have spoken least so far and see this differently.',
      '--instruction',
      header.dissentNext
        ? 'Steel-man the view nobody has argued yet.'
        : 'React to what was said and name the real disagreement.',
    );
    run(args);
    say(`Next: ${picks.join(' and ')}.`);
    return finish();
  }

  if (header.role === 'cast') {
    const keys = (header.personas ?? []) as string[];
    // the Optimist and the Devil's Advocate are fixed seats: the suggestion is for the other voices (three or four)
    const want = ['user-advocate', 'cost-hawk', 'creative-strategist'].filter((k) => keys.includes(k));
    for (const k of want) run(['board', 'cast', '--persona', k, '--why', 'A voice this topic needs.']);
    run([
      'board',
      'cast',
      '--name',
      'Skeptical Regulator',
      '--brief',
      'A cautious compliance officer who asks what could get us fined',
      '--seat',
      'Compliance',
      '--why',
      'Nobody else covers the rules.',
    ]);
    say('Here is a cast that should disagree usefully.');
    return finish();
  }

  if (header.role === 'minutes') {
    const people = (header.people ?? []) as string[];
    const bullets = people
      .map((n) => `- **${n}**: stated a clear position and held it; see the conversation.`)
      .join('\n');
    run([
      'board',
      'minutes',
      '--content',
      `## Positions\n\n${bullets}\n\n## Agreements\n\n- Test with real customers before a large commitment.\n\n## Open questions\n\n- What does one customer cost to serve?\n- Who is on call when it breaks?`,
    ]);
    say('The minutes are saved.');
    return finish();
  }

  say('Understood.');
  return finish();
}

async function main(): Promise<number> {
  if (process.env.AOM_MOCK_CHAT === 'board') return boardMain();
  if (process.env.AOM_MOCK_CHAT === 'discovery') return discoveryMain();
  if (process.env.AOM_MOCK_CHAT === 'desk') return deskMain();
  if (process.env.AOM_MOCK_CHAT === 'intake') return intakeMain();
  if (process.env.AOM_MOCK_CHAT === 'design') return designMain();
  if (process.env.AOM_MOCK_CHAT === 'ceo') return ceoChatMain();
  // A read-only scan may not call `aom card`: its task is in the prompt the runner gave the session (mock.ts).
  const scanPromptFile = process.env[MOCK_SCAN_PROMPT_ENV];
  if (scanPromptFile) {
    const task = scanTaskFromPrompt(readFileSync(scanPromptFile, 'utf8'));
    if (!task) {
      process.stderr.write('mock scan: the prompt has no scan request\n');
      return 1;
    }
    return devopsMain({ ...task, access: SCAN_ACCESS });
  }
  const card = aom(['card', '--json']);
  if (card.code !== 0) {
    process.stderr.write(`aom card failed: ${card.err}\n`);
    return 1;
  }
  const brief = JSON.parse(card.out) as Brief;
  if ((brief.shift as { kind?: string }).kind === 'devops') return devopsMain((brief as DevopsBrief).devops);
  if (brief.shift.kind === 'question') return questionMain(brief);
  if ((brief.shift as { kind?: string }).kind === 'ceo') return ceoMain(brief);
  if ((brief.shift as { kind?: string }).kind === 'ba_task') return baTaskMain(brief as BaTaskBrief);
  const stage = brief.shift.stage;
  const action = pickAction(brief, attemptIndex(brief));

  // What the shift prompt carries from the ledger (answers to earlier questions, standing orders): visible in the log.
  emit({
    kind: 'progress',
    text: `mock ledger: ${(brief.ledger ?? []).map((l) => l.body.replace(/\s+/g, ' ')).join(' | ') || 'none'}; standing orders: ${(brief.standingOrders ?? []).map((o) => o.title).join(' | ') || 'none'}`,
  });
  for (let i = 1; i <= 3; i++) {
    emit({ kind: 'progress', text: `mock ${brief.card.ref} ${stage}: step ${i}/3 (${action})` });
    await sleep(stepMs);
  }
  const scripted = brief.card.fields.mockUsage as Record<string, unknown> | undefined;
  emit({
    kind: 'usage',
    usage:
      scripted && typeof scripted === 'object'
        ? (scripted as { inputTokens: number; outputTokens: number })
        : { inputTokens: 1000, outputTokens: 200 },
  });

  if (action === 'crash') {
    process.stderr.write('mock crash\n');
    return 1;
  }
  if (action === 'hang') {
    for (;;) {
      emit({ kind: 'progress', text: 'mock hanging' });
      await sleep(100);
    }
  }

  if (action === 'devops' || action === 'devops_install') {
    // Ask this workstation's DevOps engineer (non-terminal), then carry on with the stage as usual.
    const asked = aom(['devops', action === 'devops' ? 'start the app' : 'install docker']);
    emit({
      kind: 'progress',
      text: `mock asked DevOps: ${(asked.code === 0 ? asked.out : asked.err).trim()}`,
    });
  }
  if (action === 'deps_install') {
    // a Node project: the root manifest the install works from
    if (!existsSync('package.json')) writeFileSync('package.json', '{"name":"toy","private":true}\n');
    const r = aom(['devops', 'install', 'npm', 'add', 'left-pad@1.3.0', '--dev']);
    mkdirSync('.guildwise-mock', { recursive: true });
    writeFileSync(join('.guildwise-mock', 'deps-install.txt'), `${r.code}\n${r.out}${r.err}`);
    emit({
      kind: 'progress',
      text: `mock asked DevOps to install: ${(r.code === 0 ? r.out : r.err).trim()}`,
    });
  }
  if (action === 'suggest') {
    const asked = aom([
      'backlog',
      'suggest',
      '--title',
      `Mock follow-up from ${brief.card.ref}`,
      '--description',
      `Found while working on ${brief.card.ref}.`,
      '--priority',
      'high',
      '--tag',
      'mock',
    ]);
    emit({
      kind: 'progress',
      text: `mock suggested a backlog item: ${(asked.code === 0 ? asked.out : asked.err).trim()}`,
    });
  }
  if (stage === 'build') buildWork(brief);
  if (action === 'edit_outside_scope') {
    mkdirSync('.guildwise-mock', { recursive: true });
    writeFileSync(join('.guildwise-mock', 'outside-scope.txt'), 'edited outside the role scope\n');
  }
  if (action === 'no_report') {
    emit({ kind: 'final', text: 'mock finished without reporting' });
    return 0;
  }
  if (action === 'question') {
    const q = aom([
      'question',
      '--text',
      `Mock question for ${brief.card.ref}?`,
      '--option',
      'yes',
      '--option',
      'no',
      '--recommend',
      '0',
      '--why',
      'The mock always goes on.',
      '--doing',
      `mock ${stage}`,
    ]);
    emit({ kind: 'final', text: `mock question: ${q.code === 0 ? q.out.trim() : q.err.trim()}` });
    return 0;
  }

  const r = await report(brief, action);
  emit({
    kind: 'final',
    text: r.code === 0 ? `mock reported: ${r.out.trim()}` : `mock report failed: ${(r.err || r.out).trim()}`,
  });
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`mock agent error: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  },
);
