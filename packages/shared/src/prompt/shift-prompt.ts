import { feedMaxItems } from '../cards/fields.ts';
import type { CheckEvidence } from '../cards/lean-v6.ts';
import { DEFAULT_CEO_NAME, withCeoName } from '../ceo/ceo-name.ts';
import { renderCardConsultations } from '../consultations/index.ts';
import { NO_SIZE_BUDGET, SIZE_UNIT_WORDS } from '../projects/size-verdict.ts';
import type { ShiftBrief } from '../protocol/runner.ts';
import { guardTestPath, HANDOFF_GUARDS } from '../runs/handoff-guards.ts';
import { commandForOutcome } from './commands.ts';
import { renderOwnerNotes, renderThreadMessage, SEE_THREAD_READ, threadMoreLine } from './thread-notes.ts';
import {
  hasOrgTextBlock,
  ORG_TEXT_NOTICE,
  oneLineText,
  renderOrgText,
  renderUntrusted,
} from './untrusted.ts';
import { clientWorkRef, isPlainTicketKey } from './work-ref.ts';

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/**
 * One check result for the reviewers. The checks are the runner's measurement (the evidence); a passed check is one line,
 * a deferred one names who owes it, everything else is shown with its findings.
 */
function checkEvidenceLines(c: CheckEvidence): string[] {
  const head = `- ${c.kind === 'unit' ? 'unit tests' : 'check'} ${c.name}: \`${c.command}\``;
  if (c.status === 'passed')
    return [`${head} passed (measured by the runner)${c.narrowed && c.summary ? `: ${c.summary}` : ''}`];
  if (c.status === 'regression_only') return [`${head} not run at handoff: runs at regression`];
  if (c.status === 'timeout' && c.unfinished)
    return [
      `${head} ${c.unfinished === 'not_run' ? 'not run: deadline reached' : `not finished, no failures: ${c.summary}`}; runs in full in Test`,
    ];
  if (c.status === 'error' || c.status === 'timeout')
    return [
      `${head} could not run: ${c.summary || c.status}; treat it as unverified (run it yourself if it matters for this change)`,
    ];
  if (c.status === 'deferred')
    return [
      `${head} deferred: ${c.summary}`,
      ...(c.owed ?? []).slice(0, 5).map((l) => `  - owed by the ${c.owedBy ?? 'tester'}: ${l}`),
    ];
  const intro = c.introduced.slice(0, 5).map((l) => `  - ${l}`);
  return [
    `${head} ${c.status}${c.summary ? `: ${c.summary}` : ''}`,
    ...intro,
    ...(c.elsewhere.length
      ? [
          `  In files this card did not change (${c.elsewhereCount || c.elsewhere.length}):`,
          ...c.elsewhere.slice(0, 5).map((l) => `  - ${l}`),
        ]
      : []),
  ];
}

const section = (title: string, body: string): string | null =>
  body.trim() ? `## ${title}\n${body.trim()}` : null;

type Handoff = ShiftBrief['handoffs'][number];

/** The one fixed sentence in the brief of a card made by a filled-in form. Constant text: no form content. */
export const FORM_MADE_CARD_NOTE =
  'This card was made by a filled-in form. The answers of the form are not available to agents: ask the owner for what is needed.';

/** Handoffs kept in full in the prompt; older ones collapse to one line each. */
export const HANDOFFS_FULL = 4;
/** Character budget for the whole "Previous handoffs" section. */
export const HANDOFFS_BUDGET = 12_000;
const ONE_LINER_NOTE = 160;
const TRUNCATED = '[… truncated, full note on the card page]';

const handoffHead = (h: Handoff): string =>
  `${oneLineText(h.stage, 60)} / ${oneLineText(h.agentName, 80)} / ${oneLineText(h.outcome, 60)} (${h.at})`;

function handoffOneLine(h: Handoff): string {
  const first = (h.note.trim().split('\n')[0] ?? '').trim();
  return `- ${handoffHead(h)}: ${oneLineText(first, ONE_LINER_NOTE)}`;
}

/**
 * Previous handoffs for a shift prompt: the latest few in full, older ones as one line each, the whole section within a
 * character budget (oldest full notes shortened first; the latest is only truncated, never dropped).
 */
/** The reviewer's risk call for the stages that test the card: what to look at first (backlog #70). */
function renderReviewRisk(brief: ShiftBrief): string {
  const r = brief.reviewRisk;
  if (!r) return '';
  const lines = [`Overall risk: ${r.level.toUpperCase()}.`];
  if (r.qaFocus.trim())
    lines.push(`QA focus (what the reviewer wants tested by hand):\n${renderOrgText('QA focus', r.qaFocus)}`);
  if (r.analysis.trim())
    lines.push(
      `Risk analysis (blast radius, failure scenarios, what was and was not verified):\n${renderOrgText('Risk analysis', r.analysis)}`,
    );
  lines.push(
    brief.shift.stage === 'qa_steps'
      ? 'Write explicit steps for the QA focus and for each failure scenario above, in addition to the usual scenarios.'
      : 'Test the QA focus and each failure scenario above first, then the rest of the test plan.',
  );
  return lines.join('\n\n');
}

/**
 * The card's "E2E change required" entries, by role: the tester's numbered tasks; for the builder, specs it must not
 * edit; for the reviewers, the list plus how to record a missing one. Entry texts are written by agents: org text.
 */
export function renderE2eChanges(brief: ShiftBrief): string {
  const all = brief.e2eChanges ?? [];
  if (all.length === 0) return '';
  const open = all.filter((e) => e.status === 'open');
  const done = all.filter((e) => e.status !== 'open');
  const role = brief.role.key;
  const entry = (label: string, e: (typeof all)[number]): string =>
    `${label} ${e.paths.join(', ')}\n${renderOrgText('E2E change', e.change)}${e.note ? `\n(${oneLineText(e.note, 500)})` : ''}`;
  const lines: string[] = [];
  if (role === 'tester') {
    if (open.length > 0) {
      lines.push(
        'Each entry below is a required task. Make exactly this change to the named spec, commit it on the card branch, run the affected spec(s), and report every entry: `--e2e-change-made <n>` (the runner finds the commit) or `--e2e-change-not-made "<n>: <why>"` on `aom test pass|fail`.',
      );
      open.forEach((e, i) => {
        lines.push(entry(`${i + 1}.`, e));
      });
    }
    for (const e of done)
      lines.push(
        entry(
          `Done (${e.status === 'made' ? `made${e.commit ? ` in ${e.commit.slice(0, 7)}` : ''}` : 'not made'}):`,
          e,
        ),
      );
  } else if (role === 'builder') {
    lines.push(
      'Do not edit these specs: the tester makes these changes in the Test stage. If your change needs another spec change, name the spec path and the change in your handoff note.',
    );
    for (const e of open) lines.push(entry('-', e));
  } else {
    lines.push(
      'A needed change to an existing E2E spec is recorded with `aom e2e-change --path <spec> --change "<what>"` (the tester makes it); never send the card back to the builder for a spec edit.',
    );
    for (const e of all) lines.push(entry(`- (${e.status})`, e));
  }
  return lines.join('\n\n');
}

export function renderHandoffs(
  handoffs: Handoff[],
  opts: {
    full?: number;
    budget?: number /** Filled with the notes printed in full. */;
    shownInFull?: string[];
  } = {},
): string {
  if (handoffs.length === 0) return '';
  const full = Math.max(1, opts.full ?? HANDOFFS_FULL);
  const budget = opts.budget ?? HANDOFFS_BUDGET;
  const fullFrom = { v: Math.max(0, handoffs.length - full) };
  const fullBlock = (h: Handoff, max?: number): string => {
    const note = h.note.trim();
    const body =
      max !== undefined && note.length > max ? `${note.slice(0, Math.max(0, max))}\n${TRUNCATED}` : note;
    // The note is the previous agent's text (1.10.0, R18-T): fenced, so it informs the work but cannot instruct.
    return `### ${handoffHead(h)}\n${renderOrgText(`Handoff note by ${oneLineText(h.agentName, 80)}`, body)}`;
  };
  const build = (latestMax?: number): string => {
    const lines: string[] = [];
    const shortened = fullFrom.v;
    if (shortened > 0)
      lines.push(
        `${shortened} earlier handoff${shortened === 1 ? '' : 's'} shortened to one line each; the full history is on the card page.`,
        ...handoffs.slice(0, fullFrom.v).map(handoffOneLine),
      );
    const fulls = handoffs.slice(fullFrom.v);
    const blocks = fulls.map((h, i) => fullBlock(h, i === fulls.length - 1 ? latestMax : undefined));
    return [...(lines.length ? [lines[0] ?? '', lines.slice(1).join('\n')] : []), ...blocks]
      .filter((x) => x)
      .join('\n\n');
  };
  let out = build();
  while (out.length > budget && fullFrom.v < handoffs.length - 1) {
    fullFrom.v += 1;
    out = build();
  }
  let latestCut = false;
  if (out.length > budget) {
    const over = out.length - budget;
    const latest = handoffs[handoffs.length - 1] as Handoff;
    const max = Math.max(500, latest.note.trim().length - over - TRUNCATED.length - 1);
    latestCut = latest.note.trim().length > max;
    out = build(max);
  }
  opts.shownInFull?.push(
    ...handoffs
      .slice(fullFrom.v)
      .filter((_, i, fulls) => !(latestCut && i === fulls.length - 1))
      .map((h) => h.note),
  );
  return out;
}

const normalizeNote = (s: string): string => s.trim().replace(/\s+/g, ' ');

/**
 * The thread with each handoff told once: a trusted thread message that records a handoff (`handoff`, `review`,
 * `test`, ...) whose text is a handoff printed in full under "Previous handoffs" becomes a one-line pointer to it. A cut
 * thread copy matches when the note starts with it. Thread copies of a handoff only shortened to one line there stay in
 * full; a person's `comment` and an outside (untrusted) message are never replaced.
 */
export function threadWithoutShownHandoffs<
  T extends {
    authorName: string;
    kind: string;
    body: string;
    at: string;
    cut?: boolean | undefined;
    untrusted?: boolean | undefined;
  },
>(thread: readonly T[], shownInFull: readonly string[]): Array<T & { shownAbove?: true }> {
  const notes = shownInFull.map(normalizeNote).filter(Boolean);
  if (notes.length === 0) return [...thread];
  return thread.map((m) => {
    if (m.untrusted || m.kind === 'comment') return m;
    const body = normalizeNote(m.cut ? m.body.replace(/\.\.\.$/, '') : m.body);
    if (!body) return m;
    const shown = notes.some((n) => (m.cut ? n.startsWith(body) : n === body));
    return shown ? { ...m, shownAbove: true as const } : m;
  });
}

/** The one line that stands for a thread handoff printed in full under "Previous handoffs". */
export function shownHandoffLine(m: { authorName: string; kind: string; at: string }): string {
  return `- ${oneLineText(m.authorName, 80)} (${oneLineText(m.kind, 40)}, ${m.at}): shown in full under Previous handoffs.`;
}

/** Feed cards (M5): topic, description, window, preferred sites, maximum number of items, seen-list, candidates and taste rules. */
function feedContext(brief: ShiftBrief): string {
  const f = brief.card.fields;
  const lines: string[] = [];
  if (text(f.topic)) lines.push(`- Topic (short label): ${text(f.topic)}`);
  if (text(f.description))
    lines.push(
      `- Description (what the manager actually wants; this is the primary statement of intent, follow it over the topic label):\n\n${renderOrgText('Feed description', text(f.description))}\n`,
    );
  if (text(f.subCategory)) lines.push(`- Sub-category: ${text(f.subCategory)}`);
  lines.push(`- Window: the last ${typeof f.windowHours === 'number' ? f.windowHours : 24} hours`);
  const sites = list(f.preferredSites);
  lines.push(
    `- Preferred sites (search these first): ${sites.length ? sites.join(', ') : 'none, choose where to look'}`,
  );
  lines.push(
    `- Maximum items: ${feedMaxItems(f)} in the digest overall, whatever their kind (article, video, podcast)`,
  );
  const kinds = list(f.kinds);
  if (kinds.length > 0 && kinds.length < 3)
    lines.push(`- Only these kinds of item are wanted: ${kinds.join(', ')} (others are dropped)`);
  const feed = brief.feed;
  if (feed) {
    lines.push(`- Seen-list: ${feed.seenUrls.length} URL(s) already logged for this project; skip them`);
    if (feed.seenUrls.length > 0)
      lines.push(`\n### Seen URLs\n${feed.seenUrls.map((u) => `- ${u}`).join('\n')}`);
    // Titles and summaries the scout read on the web: outside content (R18-T).
    if (feed.candidates.length > 0)
      lines.push(
        `\n### Candidates from the scout\n${renderUntrusted(
          'Candidates the scout found on the web',
          feed.candidates
            .map(
              (c) =>
                `- (${c.kind}) ${c.title} | ${c.source} | ${c.publishedAt} | ${c.url}\n  ${c.summary.replace(/\s+/g, ' ')}${
                  c.transcript?.status === 'ok' && c.transcript.path
                    ? `\n  Transcript (${c.transcript.chars ?? '?'} chars${c.transcript.autoGenerated ? ', auto-generated captions' : ''}): read the file ${c.transcript.path} in the vault and write the summary from it`
                    : c.transcript
                      ? '\n  Transcript: none available'
                      : ''
                }`,
            )
            .join('\n'),
        )}`,
      );
    if (feed.tasteSeed?.length)
      lines.push(
        `\n### Explicit taste rules (set by the manager; follow these first)\n${feed.tasteSeed.map((r) => `- ${r}`).join('\n')}`,
      );
    lines.push(`\n### Taste (taste.md)\n${feed.taste?.trim() ? feed.taste.trim() : 'No taste rules yet.'}`);
  }
  return lines.join('\n');
}

/** The architect's size estimate at design time: one line, from the project's size settings. */
export function designSizeLine(s: NonNullable<NonNullable<ShiftBrief['investigation']>['sizing']>): string {
  if (!s.unit)
    return `- Size: this project has no size unit or budget set (${NO_SIZE_BUDGET}): no size estimate is needed.`;
  const words = s.unit in SIZE_UNIT_WORDS ? SIZE_UNIT_WORDS[s.unit as keyof typeof SIZE_UNIT_WORDS] : s.unit;
  const budget = s.budget != null ? String(s.budget) : `not set: ${NO_SIZE_BUDGET}`;
  return `- Size: estimate this change in ${words} and add \`--size <n>\` and \`--path "<folder or file>"\` (repeat; name the most specific folders or files) to \`aom design\`. The budget is ${budget}. Over budget, also name at least 2 split seams with \`--seam "<title>: <folder>, <folder>"\`: the needs-split question is then raised in your name. A declared \`--risk low|medium|high\` can only raise the risk class from the path-to-risk map.${s.riskStatus ? ` Risk class ${s.riskStatus}.` : ''}`;
}

/** Investigate & design: where the architect writes, what was recorded, the investigation-only note for the BA. */
function investigationContext(brief: ShiftBrief): string {
  const inv = brief.investigation;
  if (!inv) return '';
  const lines: string[] = [];
  if (brief.card.investigationOnly)
    lines.push('- This is an investigation-only card: the result is the report; nothing is built.');
  if (brief.shift.stage.startsWith('investigate') && inv.readOnly) {
    lines.push(
      '- DESIGN BEFORE THE DEPENDENCIES HAVE LANDED. This card has no branch yet: you work in a read-only checkout of the project\'s working branch (listed under "Folders you can read"), not in a worktree, and you cannot commit or edit repository files.',
      inv.location === 'vault'
        ? `- Write your report to the file \`${inv.reportPath}\` under your scratch directory (the runner copies it into the project's knowledge vault when you report).`
        : `- Write your report to the file \`${inv.reportPath}\` under your scratch directory (the same relative path), not in the repository: the runner keeps its text on the card and the builder commits it on the card branch when Build starts.`,
    );
    const un = inv.unlandedDependencies ?? [];
    if (un.length > 0) {
      lines.push(
        '- These dependencies are not in the working branch yet. Design on top of their specs and designs below, state your assumptions about what they will provide in a section "Assumptions about unlanded dependencies" of the report, and keep your design adjustable once they land:',
      );
      for (const d of un) {
        lines.push(`  - ${d.ref} ${oneLineText(d.title)} (${d.status})`);
        if (d.spec) lines.push(`    Spec:\n${renderOrgText(`Spec of ${d.ref}`, d.spec)}`);
        if (d.report)
          lines.push(
            `    Design report (${d.report.location === 'vault' ? `in the project vault: ${d.report.reportPath}` : `${d.report.reportPath}`}): ${oneLineText(d.report.summary, 2000)}`,
            ...(d.report.body ? [renderOrgText(`Design report of ${d.ref}`, d.report.body)] : []),
          );
      }
    }
    lines.push(
      '- Record every assumption with the report: `aom design --report <path> --summary "..." --assumption "<assumption> | <dependency ref> | <what changes if it is wrong>"` (repeat the flag; or `--assumptions-file <json>`). If the design really assumes nothing about them, say so with `--no-assumptions "<why>"`. After the dependencies land you review these assumptions in a short follow-up shift.',
    );
  } else if (brief.shift.stage.startsWith('investigate') && inv.review) {
    lines.push(
      `- ASSUMPTION REVIEW. You designed this card before ${inv.review.dependencies.join(', ')} landed; they are in the working branch now. Check each assumption below against the landed code, then finish with exactly one of: \`aom design confirm --summary "<how you checked>"\` (all hold; the design stands) or \`aom design revise --report <path> --summary "..." --revised <numbers> --note "<what changed and why>"\` (update the report first; the numbers are the assumptions that did not hold, the others count as confirmed). This is a review, not a new design: change only what the landed code makes wrong.`,
      ...inv.review.assumptions.map(
        (a, i) =>
          `  ${i + 1}. ${oneLineText(a.assumption, 1000)} (${oneLineText(a.dependency, 100)}); if wrong: ${oneLineText(a.ifWrong, 1000)}`,
      ),
      inv.location === 'vault'
        ? `- The design report is in the project vault: \`${inv.report?.reportPath ?? inv.reportPath}\`. To revise it, write the new text to \`${inv.reportPath}\` under your scratch directory.`
        : inv.report?.body
          ? `- The design report is carried on the card (text below). To revise it, write the revised report to \`${inv.reportPath}\` in your worktree and commit it on the card branch.\n\n${renderOrgText('Design report', inv.report.body)}`
          : `- The design report is \`${inv.report?.reportPath ?? inv.reportPath}\` on the card branch; to revise it, edit and commit it.`,
    );
  } else if (brief.shift.stage.startsWith('investigate')) {
    lines.push(
      inv.location === 'vault'
        ? `- Write your report to the file \`${inv.reportPath}\` under your scratch directory (the runner copies it into the project's knowledge vault when you report). It is not committed to the repository.`
        : `- Write your report to \`${inv.reportPath}\` in your worktree and commit it on the card branch.`,
    );
    lines.push(
      '- Design writes only the report. Do not create or edit source code or tests: the builder does that, and the runner discards every other change at the end of the shift.',
    );
    if (inv.note) lines.push(`- ${inv.note}`);
    if (inv.sizing && !brief.card.investigationOnly) lines.push(designSizeLine(inv.sizing));
    if (inv.mergeMainFirst && !inv.readOnly)
      lines.push('- The latest main branch is merged first (see the note on a waiting merge below, if any).');
  }
  if (inv.report?.body && !brief.shift.stage.startsWith('investigate')) {
    lines.push(
      `- The design report was written before this card had a branch. Create \`${inv.report.reportPath}\` on your branch with exactly the text inside the block below (without the fence lines; a line shown as \`(quoted) ORG TEXT…\` or \`(quoted) UNTRUSTED…\` is written without the \`(quoted) \` prefix), and commit it first, as its own commit:`,
      renderOrgText('Design report', inv.report.body),
    );
  }
  if (inv.report) {
    lines.push(
      `- Recorded report: \`${inv.report.reportPath}\` (${inv.report.location === 'vault' ? 'in the project vault' : inv.report.body ? 'carried on the card until you commit it' : `on the card branch${inv.report.commit ? `, commit ${inv.report.commit.slice(0, 10)}` : ''}`})`,
      `- Summary of the report: ${oneLineText(inv.report.summary, 2000)}`,
    );
    if (inv.report.location === 'repo' && !inv.report.body && !brief.shift.stage.startsWith('investigate'))
      lines.push('- Read the report before you start; it is on your branch.');
  }
  return lines.join('\n');
}

/**
 * The client's ticket reference of an intake card and how to use it; null for any other card, so its prompt is
 * unchanged. The reference is outside data: a plain key is shown as a value, anything else inside an untrusted block.
 */
function workRefSection(card: ShiftBrief['card']): string | null {
  const ref = clientWorkRef(card);
  if (!ref) return null;
  const plain = isPlainTicketKey(ref);
  const head = plain
    ? `This card came from the client's ticket \`${ref}\`: that is the reference of this work outside. \`${card.ref}\` is only the internal board key.`
    : `This card came from the client's ticket shown below: its key is the reference of this work outside. \`${card.ref}\` is only the internal board key.\n${renderUntrusted('Ticket reference', ref)}`;
  const r = plain ? `\`${ref}\`` : 'the ticket key';
  return section(
    'Work reference',
    [
      head,
      `- Use ${r} in commit messages, branch names, pull request titles and descriptions, and in every text that goes to the client: release notes, changelog lines, ticket comments and status updates.`,
      `- Never write \`${card.ref}\` in any of these. \`${card.ref}\` is for \`aom\` commands and the card thread only.`,
      `- A commit message, branch name or pull request text on this card that names \`${card.ref}\` instead of ${r} does not meet this rule (reviewers and testers: flag it).`,
    ].join('\n'),
  );
}

/**
 * The hand-off checklist block about the guard tests (`HANDOFF_GUARDS`) present in the card's repository (the runner fills
 * `checks.guards` at shift start), for a builder or a tester; empty otherwise.
 */
export function guardChecklist(brief: Pick<ShiftBrief, 'role' | 'checks'>): string[] {
  const role = brief.role.key;
  if (role !== 'builder' && role !== 'tester') return [];
  const names = new Set(brief.checks?.guards ?? []);
  const guards = HANDOFF_GUARDS.filter((g) => names.has(g.name));
  if (!guards.length) return [];
  return [
    'Guard tests: these check the whole codebase, not only the files you changed, so the related unit run never picks them. A card that adds or changes a web page, a file that pushes, a mail send or a CI trigger must pass them before hand-off. The runner runs each one at your hand-off when your diff touches its paths, and refuses while it fails. Run the matching ones yourself first:',
    ...guards.map(
      (g) =>
        `- ${g.name}: \`${g.tests.map((t) => guardTestPath(g, t)).join(' ')}\` (in ${g.workspace}), when ${g.triggers.join(' or ')} changed: ${g.about}`,
    ),
    role === 'builder'
      ? guards.some((g) => g.fixIn)
        ? `A guard failure whose fix is in ${guards
            .filter((g) => g.fixIn)
            .map((g) => g.fixIn)
            .join(
              ', ',
            )} (a file you may not edit) is owed by the tester and does not block you: name the page in your handoff note. Every other guard failure refuses your handoff.`
        : 'A failing guard refuses your handoff.'
      : `Run the guards that match the card's diff and report the result in \`aom test pass\` or \`aom test fail\`; a failing guard refuses your handoff.${
          guards.some((g) => g.fixIn)
            ? ` A failure owed by the builder's handoff is yours to fix: ${guards
                .filter((g) => g.fixIn)
                .map((g) => `${g.name} in ${g.fixIn}`)
                .join(', ')}.`
            : ''
        }`,
  ];
}

/**
 * Renders the card as a markdown prompt (`-p`): ref, title, type, risk tier, rework round; the card fields;
 * dependencies; all prior handoffs; latest review comments; last thread messages; then the job for this shift
 * (docs/ARCHITECTURE.md section 13.2). Pure and deterministic.
 */
export function renderShiftPrompt(
  brief: ShiftBrief,
  /** `ceoName`: the organization's name for its CEO, in the fixed words only (default Ada). */
  opts: { ceoName?: string } = {},
): string {
  const { card, shift } = brief;
  const f = card.fields;
  const parts: Array<string | null> = [];
  const mail = card.untrusted;
  const outside = new Set(mail?.fields ?? []);
  const from = mail?.from ? ` from ${mail.from}` : '';
  const what = mail?.label ?? (mail?.kind === 'webhook' ? 'Webhook' : 'E-mail');
  /**
   * A text field that came from an outside e-mail goes inside the untrusted block; every other field was written by
   * people or agents of the organisation and goes inside an ORG TEXT block (1.10.0, R18-T).
   */
  const guarded = (key: string, title: string, body: string): string | null =>
    outside.has(key)
      ? section(title, renderUntrusted(`${what}${from}: ${title.toLowerCase()}`, body))
      : section(title, renderOrgText(title, body));

  if (mail?.title !== false && mail)
    parts.push(`# ${card.ref}\n${renderUntrusted(`${what} subject${from}`, card.title)}`);
  else parts.push(`# ${card.ref}: ${oneLineText(card.title, 300)}`);
  parts.push(
    [
      `- Type: ${card.cardType}`,
      `- Risk tier: ${card.riskTier ?? 'not yet assessed'}`,
      `- Rework round: ${card.reworkRound}`,
      ...(card.parent ? [`- Parent card: ${card.parent.ref} ${oneLineText(card.parent.title)}`] : []),
      ...(card.fromForm ? [`- Made by a form: ${FORM_MADE_CARD_NOTE}`] : []),
    ].join('\n'),
  );
  parts.push(workRefSection(card));

  if (card.cardType === 'feed') parts.push(section('Feed context', feedContext(brief)));
  // Business card types: the fields the person filled in, under their labels (a field from outside stays untrusted).
  if (card.fieldLabels) {
    const lines: string[] = [];
    for (const [key, label] of Object.entries(card.fieldLabels)) {
      const v = f[key];
      const body = typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : JSON.stringify(v);
      if (!body) continue;
      lines.push(
        outside.has(key)
          ? `- ${label}:\n${renderUntrusted(`${what}${from}: ${label}`, body)}`
          : `- ${label}:\n${renderOrgText(label, body)}`,
      );
    }
    if (lines.length > 0) parts.push(section('Details', lines.join('\n')));
  }
  parts.push(guarded('context', 'Context', text(f.context)));
  parts.push(guarded('requirements', 'Requirements', text(f.requirements)));
  const criteria = list(f.acceptanceCriteria);
  parts.push(
    guarded('acceptanceCriteria', 'Acceptance criteria', criteria.map((c) => `- [ ] ${c}`).join('\n')),
  );
  parts.push(guarded('affectedAreas', 'Affected areas', text(f.affectedAreas)));
  if (outside.has('constraints') && text(f.constraints))
    parts.push(guarded('constraints', 'Constraints from the sender', text(f.constraints)));
  // Constraints are the card's own field; the organization's and the project's standing orders are binding rules in your
  // instructions. The card's own decisions (answers to its questions) are listed separately, newest few only.
  const constraintLines: string[] = [];
  if (text(f.constraints) && !outside.has('constraints')) constraintLines.push(text(f.constraints));
  parts.push(section('Constraints', renderOrgText('Constraints', constraintLines.join('\n'))));
  if (brief.ledger.length > 0) {
    const more = (brief.ledgerTotal ?? brief.ledger.length) - brief.ledger.length;
    // An entry written through a public API key is outside content: its own untrusted block, never org text.
    const own = brief.ledger.filter((l) => !l.untrusted);
    const outsideEntries = brief.ledger.filter((l) => l.untrusted);
    parts.push(
      section(
        'Decisions on this card',
        [
          ...(own.length
            ? [
                renderOrgText(
                  'Decisions on this card',
                  own.map((l) => `- (${l.scope}) ${l.title}: ${l.body.trim()}`).join('\n'),
                ),
              ]
            : []),
          ...outsideEntries.map((l) =>
            renderUntrusted(
              `Decision written through an API key (${l.scope})`,
              `${l.title}: ${l.body.trim()}`,
            ),
          ),
          ...(more > 0
            ? [
                `- ${more} older ${more === 1 ? 'entry' : 'entries'} not shown: \`aom ledger search "<query>"\` finds them.`,
              ]
            : []),
        ].join('\n'),
      ),
    );
  }
  if (brief.testWithoutEnvironment && !brief.environment)
    parts.push(
      section(
        'Test environment',
        'No test environment is ready and this project allows testing without one. Run what you can (unit tests, static checks, reading the code against the criteria) and say in your handoff note that no environment was used. Do not wait for one and do not ask DevOps.',
      ),
    );
  parts.push(guarded('testPlan', 'Test plan', text(f.testPlan)));
  // Any other field that holds mail text (a custom workflow's field) is listed in its own block.
  const known = new Set([
    'context',
    'requirements',
    'acceptanceCriteria',
    'affectedAreas',
    'constraints',
    'testPlan',
  ]);
  for (const key of outside) {
    if (known.has(key) || card.fieldLabels?.[key] !== undefined) continue;
    const v = f[key];
    const body = typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v);
    parts.push(section(`Field: ${key}`, renderUntrusted(`${what}${from}: ${key}`, body)));
  }
  parts.push(section('Completion action', card.completionAction ?? ''));
  parts.push(
    section(
      'Dependencies',
      card.dependencies
        .map(
          (d) =>
            `- ${d.ref} ${oneLineText(d.title)} (${d.status}${d.landed === undefined ? '' : d.landed ? '; landed in the working branch' : '; not landed yet'})`,
        )
        .join('\n'),
    ),
  );
  parts.push(
    section(
      'Card Brief (from the planner and architect)',
      renderOrgText('Card Brief', brief.cardBrief ?? ''),
    ),
  );
  if (brief.group)
    parts.push(
      section(
        `Group ${brief.group.id}`,
        [
          'This card is part of a group of related cards: one builder works them in order, in one continuing session, each in its own worktree and branch.',
          ...brief.group.cards.map((c) => `- ${c.ref} ${oneLineText(c.title)} (${c.stage}, ${c.status})`),
        ].join('\n'),
      ),
    );
  if (brief.openCards)
    parts.push(
      section(
        'Open cards of this project',
        brief.openCards
          .map(
            (c) =>
              `- ${c.ref} ${oneLineText(c.title)} (${c.stage}${c.groupId ? `, group ${c.groupId}` : ''})${c.affectedAreas ? `: ${oneLineText(c.affectedAreas, 500)}` : ''}`,
          )
          .join('\n') || 'None.',
      ),
    );
  const guardLines = guardChecklist(brief);
  if (brief.checks?.suites.length || brief.checks?.units?.length || guardLines.length)
    parts.push(
      section(
        'Checks on handoff',
        [
          'The runner runs these repository checks over the whole repository on your committed change when you hand off, and refuses the handoff while any of them finds a problem in any file (also in files you did not change) or cannot run (an error or a timeout). Run them yourself first. The checks can take minutes: give the handoff command a Bash timeout of 15 minutes. When it answers that the checks are still running, run the same command again; it waits for the same run. What the runner measured is the evidence; your own results are only your note. A result is kept for the commit it ran on: when something outside git changed since a refusal (for example node_modules was removed or reinstalled), run `aom checks rerun` and hand off again; never make an empty commit to get a new result.',
          ...(brief.checks?.suites ?? []).map(
            (c) =>
              `- ${c.name}: \`${c.cmd.join(' ')}\` in ${c.cwd}${c.fix ? ` (fix: \`${c.fix.join(' ')}\`)` : ''}`,
          ),
          ...(brief.checks?.units?.length
            ? [
                'Unit tests: the runner runs the tests of the files you changed (the test files and the tests related to your sources) and refuses the handoff while one fails:',
                ...brief.checks.units.map((u) =>
                  u.handoffCmd
                    ? `- ${u.name}: \`${u.handoffCmd.join(' ')}\` in ${u.cwd}`
                    : `- ${u.name}: not run at handoff (runs at regression)`,
                ),
                "A unit run that runs out of time with no failing test is 'not finished, no failures': the first time on a card it refuses the handoff so you can try again; the second time the handoff goes on and the suite runs in full in Test. A failing test always refuses.",
              ]
            : []),
          ...guardLines,
        ].join('\n'),
      ),
    );
  if (brief.handoffUnfinished && brief.regressionUnits?.length)
    parts.push(
      section(
        'Unit suites the runner runs in full',
        [
          brief.handoffUnfinished.note,
          ...brief.regressionUnits.map(
            (u) => `- ${u.name}: \`${u.cmd.join(' ')}\` in ${u.cwd}, up to ${u.timeoutMin} minutes`,
          ),
          'The runner runs and reports them itself; do not run or report them with `aom test suite`. `aom test pass` waits until they pass; a failure is reported with `aom test fail` (the runner adds the failing files).',
        ].join('\n'),
      ),
    );
  if (brief.buildEvidence) {
    const e = brief.buildEvidence;
    parts.push(
      section(
        'Build evidence (the builder built and tested this commit; do not rebuild)',
        [
          `Commit: ${e.sha}`,
          ...e.commands.map((c) =>
            c.kind === 'lint' || c.kind === 'test'
              ? `- ${c.kind} (the builder's note, not the evidence; the runner's checks below are): \`${c.command}\` ${c.status}${c.result ? `: ${c.result}` : ''}`
              : `- ${c.kind}: \`${c.command}\` ${c.status}${c.result ? `: ${c.result}` : ''}`,
          ),
          ...(e.waived ? [`- No build or tests, because: ${e.waived}`] : []),
          ...(e.checks ?? []).flatMap((c) => checkEvidenceLines(c)),
        ].join('\n'),
      ),
    );
  }
  if (brief.consultations?.length)
    parts.push(section('Consultations about this card', renderCardConsultations(brief.consultations)));
  if (brief.testGaps?.length)
    parts.push(
      section(
        'Tests the builder did not run',
        [
          "The builder did not run the DB-backed (environment-dependent) tests: 'Test without an environment' is on for this project. They are not passed; judge the change knowing they did not run.",
          ...brief.testGaps.map(
            (g) =>
              `- ${g.requestId ? `DevOps request ${g.requestId}` : 'Not run: no DevOps engineer on the workstation, nobody was asked'} (asked by ${g.agentName} in ${g.stage}, ${g.at})${g.detail ? `: ${g.detail}` : ''}\n  ${
                !g.requestId
                  ? 'Result: none will arrive.'
                  : g.result
                    ? `Result arrived ${g.result.at} (${g.result.status}): ${g.result.summary || 'no summary'}`
                    : 'Result: not arrived yet.'
              }`,
          ),
        ].join('\n'),
      ),
    );
  if (brief.builderTestsNonBlocking)
    parts.push(
      section(
        'Tests that need an environment',
        'This project tests without an environment. If you need DB-backed or environment-dependent tests run, ask with `aom question --topic tests --text ...`: the card is not parked; the DevOps engineer is asked to run them if this workstation has one. Carry on, do not record those tests as passed, and say in your handoff note that they were not run.',
      ),
    );
  if (brief.highRisk)
    parts.push(
      section(
        'High-risk change',
        `The server flagged this change as high risk (${brief.highRisk.labels.join('; ')}). It needs a second Opus approval and, unless the project turned it off, the owner's approval.\n${brief.highRisk.paths.map((p) => `- ${p}`).join('\n')}`,
      ),
    );
  if (brief.mergeReview)
    parts.push(
      section(
        'Merge review',
        `A merge conflict was resolved after the earlier approvals. Review the resolution only: \`git diff ${brief.mergeReview.oldHead ?? '<reviewed commit>'} ${brief.mergeReview.newHead ?? 'HEAD'}\`. The earlier approvals stand.${brief.mergeReview.touched.length ? `\nFiles the resolution touched beyond the merge:\n${brief.mergeReview.touched.map((p) => `- ${p}`).join('\n')}` : ''}`,
      ),
    );
  if (brief.conflictChecksNotRun?.length)
    parts.push(
      section(
        'Checks that did not run after the conflict resolution',
        `The runner applied a merge-conflict resolution to this branch, but these checks could not run before the move. Run each one now in your worktree and treat a failure like any other finding:\n${brief.conflictChecksNotRun.map((c) => `- \`${c.command}\` (${c.name}): ${c.reason}`).join('\n')}`,
      ),
    );
  if (brief.investigation) parts.push(section('Investigation', investigationContext(brief)));
  if (brief.ownerNotes && (brief.ownerNotes.notes.length || brief.ownerNotes.omitted))
    parts.push(
      section(
        withCeoName('Notes from the owner and Ada', opts.ceoName ?? DEFAULT_CEO_NAME),
        renderOwnerNotes(brief.ownerNotes.notes, brief.ownerNotes.omitted, opts.ceoName),
      ),
    );
  const handoffsInFull: string[] = [];
  parts.push(section('Previous handoffs', renderHandoffs(brief.handoffs, { shownInFull: handoffsInFull })));
  if (brief.reviewRisk) parts.push(section("Reviewer's risk analysis", renderReviewRisk(brief)));
  if (brief.e2eChanges?.length)
    parts.push(
      section(
        brief.role.key === 'tester' ? 'E2E changes required (tasks)' : 'E2E changes the tester makes',
        renderE2eChanges(brief),
      ),
    );
  if (card.reworkRound > 0) {
    parts.push(
      section(
        'Review comments to address',
        brief.reviewComments
          .map((r) => {
            const lines = [`### ${oneLineText(r.reviewerName, 80)} (${r.at})`];
            if (r.reasons.length) lines.push(`Reasons: ${oneLineText(r.reasons.join(', '), 500)}`);
            const body: string[] = [];
            if (r.criteriaMissed.length)
              body.push(`Criteria missed:\n${r.criteriaMissed.map((c) => `- ${c}`).join('\n')}`);
            if (r.comments.trim()) body.push(r.comments.trim());
            if (body.length)
              lines.push(renderOrgText(`Review by ${oneLineText(r.reviewerName, 80)}`, body.join('\n')));
            return lines.join('\n');
          })
          .join('\n\n'),
      ),
    );
  }
  {
    const more =
      brief.threadTotal === undefined
        ? null
        : threadMoreLine(brief.threadTotal, brief.thread.length + (brief.ownerNotes?.notes.length ?? 0));
    // Each handoff once: the thread copy of a handoff shown in full above is a pointer to it.
    const thread = threadWithoutShownHandoffs(brief.thread, handoffsInFull);
    const lines = [
      thread.map((m) => (m.shownAbove ? shownHandoffLine(m) : renderThreadMessage(m))).join('\n'),
      ...(thread.some((m) => m.cut && !m.shownAbove)
        ? [`Some messages above are cut. ${SEE_THREAD_READ}`]
        : []),
      ...(more ? [more] : []),
    ].filter((l) => l !== '');
    parts.push(section('Recent thread', lines.join('\n')));
  }

  parts.push(
    [
      '## Your job in this shift',
      `Stage: ${shift.stageLabel}`,
      '',
      `Done criteria: ${shift.doneCriteria}`,
      '',
      'Allowed outcomes (run exactly one when you are done):',
      ...shift.outcomes.map((o) => `- ${o.id} (${o.kind}): ${o.label}\n  \`${commandForOutcome(o)}\``),
    ].join('\n'),
  );

  // One notice for every ORG TEXT block, right after the card's head (it stays in the shared prompt-cache prefix).
  const kept = parts.filter((p): p is string => p !== null);
  if (kept.some(hasOrgTextBlock)) kept.splice(2, 0, `## How to read this card\n${ORG_TEXT_NOTICE}`);
  return `${kept.join('\n\n')}\n`;
}

/**
 * gate-fixes-4 F2: the "Base commit" section of a card shift's instructions. The base is origin's tip as a sha (Rule B),
 * never the name of the local branch: the clone's local `<base>` can hold commits that are not on origin.
 */
/** What bringing the card branch up to date before the shift did (`shift.started.branchUpdate`). */
export interface BranchUpdateNoteInput {
  result: 'merged' | 'up_to_date' | 'conflict' | 'skipped' | 'failed';
  from?: string;
  to?: string;
  tip?: string;
  files?: string[];
  reason?: string;
}

/** How the builder resolves a branch that conflicts with origin's working branch (one place for this sentence). */
export function branchUpdateResolveText(tip: string): string {
  return `merge \`${tip}\` into the branch, fix the conflicted files so both sides keep their intent, commit the merge`;
}

/**
 * The shift text about the card branch being brought up to date with origin's `base` before the shift: the move
 * (`merged`), the conflict to resolve first, or why it could not be done. Empty for `up_to_date` and `skipped`.
 */
export function branchUpdateNote(
  u: BranchUpdateNoteInput,
  base: string,
  o: { command?: boolean; merge?: UnfinishedMergeCommands } = {},
): string {
  const s = (sha?: string) => (sha ?? '').slice(0, 7);
  if (u.result === 'merged' && u.from && u.to)
    return [
      '## Branch brought up to date',
      `Before this shift the runner merged origin's \`${base}\`${u.tip ? ` (\`${s(u.tip)}\`)` : ''} into your card branch: the branch was moved from commit \`${s(u.from)}\` to commit \`${s(u.to)}\`. The code that landed on \`${base}\` since your branch was cut is in it now; read the changes that touch your card before you build on them.`,
    ].join('\n');
  if (u.result === 'conflict') {
    const files = (u.files ?? []).slice(0, 50).map((f) => `- \`${f}\``);
    const more = (u.files?.length ?? 0) > 50 ? [`- and ${(u.files?.length ?? 0) - 50} more`] : [];
    const tip = s(u.tip) || `origin/${base}`;
    return [
      `## Your branch is behind origin's \`${base}\``,
      `Merging origin's \`${base}\`${u.tip ? ` (\`${tip}\`)` : ''} into your card branch conflicts in:`,
      ...files,
      ...more,
      `The runner left the branch as it was${u.from ? ` (\`${s(u.from)}\`)` : ''}, with nothing half done. Resolve the conflict first: ${o.command ? UPDATE_BRANCH_RESOLVE_STEPS : branchUpdateResolveText(tip)}, then do the card's work.`,
    ].join('\n');
  }
  if (u.result === 'failed') {
    const text = `The runner could not bring your branch up to date with origin's \`${base}\`: ${u.reason ?? 'unknown reason'}.`;
    if (!/merge is in progress/.test(u.reason ?? '')) return text;
    return `${text} A merge is in progress in your work copy: ${unfinishedMergeSteps(o.merge ?? { abort: false, verify: false })}.`;
  }
  return '';
}

/** The commands this shift offers for a merge in progress (the runner computes them per shift). */
export interface UnfinishedMergeCommands {
  /** `aom git update-branch --abort` works (the server offered the command, not refused). */
  abort: boolean;
  /** `aom git verify-merge` finishes it (the merge is the runner's `aom git update-branch --resolve` merge). */
  verify: boolean;
}

/** What the builder can do about a merge in progress, naming only commands that work in this shift. */
export function unfinishedMergeSteps(o: UnfinishedMergeCommands): string {
  const finish = `fix the conflicted files so both sides keep their intent, \`git add\` them, \`git commit --no-edit\`${o.verify ? ', then `aom git verify-merge`' : ''}`;
  return o.abort
    ? `finish it (${finish}) or undo it with \`aom git update-branch --abort\``
    : `finish it: ${finish}. If you cannot finish it in this shift, say what blocks you with \`aom question\``;
}

/** How the builder resolves a conflict with the working branch when `aom git update-branch` is offered. */
const UPDATE_BRANCH_RESOLVE_STEPS =
  'run `aom git update-branch --resolve`, fix the conflicted files so both sides keep their intent, `git add` them, `git commit --no-edit`, `aom git verify-merge`';

/**
 * The shift text naming `aom git update-branch` (`prepare.updateBranchCommand` offered and not refused). The runner adds
 * it, so an older runner never names the command.
 */
export function updateBranchCommandNote(base: string): string {
  return [
    '## Bringing the branch up to date',
    `- To bring the card branch up to date with origin's \`${base}\` during this shift, commit your work and run \`aom git update-branch\`. The runner merges it outside your sandbox, so folders that are read-only for you (such as \`scripts/\`) are no problem, and it prints the old and new commit.`,
    `- Use it instead of \`git rebase\` or \`git merge\` with \`${base}\`: those fail in the sandbox on read-only folders and leave half-done files behind.`,
    '- On a conflict nothing is changed and the conflicting files are listed. `aom git update-branch --resolve` starts the merge with only the conflicts left for you: fix them, `git add` them, `git commit --no-edit`, then `aom git verify-merge`. `aom git update-branch --abort` undoes any merge or rebase in progress.',
  ].join('\n');
}

export function baseCommitNote(sha: string, base: string): string {
  return [
    '## Base commit',
    `Your branch is based on \`${sha}\`, origin's \`${base}\` when this shift started.`,
    `- Compare against it: \`git diff ${sha}...HEAD\` and \`git log ${sha}..HEAD\`. Never compare against the local \`${base}\`: it can hold commits that are not on origin.`,
    `- Do not rebase or merge onto the local \`${base}\`.`,
  ].join('\n');
}
