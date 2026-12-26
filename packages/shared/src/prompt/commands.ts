import type { ShiftBrief } from '../protocol/runner.ts';

type BriefOutcome = ShiftBrief['shift']['outcomes'][number];

/**
 * `aom` talks to the runner through a socket the shell sandbox blocks: it only works as a command of its own. A pipe,
 * redirect, `;`, `&&`, `cd` or `$(...)` around it keeps it inside the sandbox, where it fails. Said in every prompt
 * that has the agent run `aom`.
 */
export const AOM_NO_PIPES_NOTE =
  'Run every `aom` command on its own: no pipes, redirects, `;`, `&&`, `cd` or `$(...)` around it (for example `aom ledger search "tech stack"`, not `aom ledger search "tech stack" | head`), or it runs inside the shell sandbox and cannot reach the runner.';

/** The exact `aom` command line an agent runs to report `outcome` (docs/ARCHITECTURE.md section 13.4). */
export function commandForOutcome(outcome: BriefOutcome): string {
  // A design review (code v9) shares the ids `approve` and `send_back` with the code review and the approval steps.
  if (outcome.data === 'designReview') {
    if (outcome.id === 'approve')
      return 'aom design-review approve --note "<why the design meets the card>" --checklist-file <criteria.json>   # [{ "criterion", "verdict": "addressed|missing|unclear", "note" }], one per acceptance criterion';
    if (outcome.id === 'send_back')
      return 'aom design-review send-back --reason "<what is missing or wrong>" [--reason "<another gap>"]... [--checklist-file <criteria.json>] [--note "<more>"]';
  }
  switch (outcome.id) {
    case 'planned':
      return 'aom plan --note "<planning note for the architect: affected areas and files, relevant docs, overlaps with other cards, what you grouped and why>"';
    case 'handoff':
      if (outcome.data === 'buildHandoff')
        return 'aom handoff --note "<what you did, what to look at, anything risky>" --build-command "<build command you ran>" --build-result "<what it printed>" --test-command "<unit test command you ran>" --test-result "<what it printed>"   # or --no-evidence "<why there is nothing to build or test>"';
      if (outcome.data === 'investigation')
        return 'aom design --report <report path> --summary "<3-6 lines for the builder: what to build and where>"';
      if (outcome.data === 'candidates')
        return 'aom handoff --note "<what you searched>" --data-file <candidates.json>   # { "items": [ { kind, url, title, source, publishedAt, summary } ] }';
      return 'aom handoff --note "<what you did, what to look at, anything risky>"';
    case 'report':
      if (outcome.data === 'investigation')
        return 'aom investigate --report <report path> --summary "<what you found and recommend>"';
      return `aom outcome report --note "<summary>"`;
    case 'approve':
      return 'aom review approve --score <1-5> --checklist-file <checklist.json> --risk <low|medium|high> --risk-file <risk-analysis.md> [--qa-focus "<what a person should test>"] --note "<why this meets the card>"';
    case 'changes':
      return 'aom review changes --reason <reason>[,<reason>] --score <1-5> --checklist-file <checklist.json> --risk <low|medium|high> --risk-file <risk-analysis.md> --criteria-missed "<criterion>" --note "<specific, actionable comments>"';
    case 'pass':
      return 'aom test pass --evidence "<what you ran and saw>" --command "<command you ran>"';
    case 'fail':
      return 'aom test fail --title "<bug title>" --note "<what failed and how to reproduce>" --evidence-file <path>';
    case 'digest':
      return 'aom digest --file <digest.json> --note "<what you picked and why>"   # { "items": [ ... ] }, empty when nothing qualifies';
    case 'published':
      return 'aom publish --file <note.md> --title "<title>" --citations-file <citations.json>   # citations: [ { url, title } ] of pages you opened; no citations, no publication';
    case 'unsupported':
      return 'aom outcome unsupported --note "<each unsupported claim and why>"';
    case 'steps':
      return 'aom outcome steps --note-file <steps.md>   # markdown: scenarios as headings, each step "- [ ] do ... / expect ..."; read-only, change nothing';
    case 'finalized':
      return 'aom finalize --note "<note>" --checklist-file <checklist.json>   # the requirement checklist: every requirement and acceptance criterion with class (required|optional), verdict (met|not_met|deferred) and reason; runs the card\'s own completion action; never pass --action, only the manager changes it';
    case 'devops_done':
      return 'aom devops-done --summary "<what you did>" --command "<command you ran>"   # or --summary-file <scratch>/devops-summary.md --commands-file <scratch>/devops-commands.txt when the text has paths, $, ~ or backticks';
    case 'devops_not_needed':
      return 'aom devops-not-needed --checked "<one line: what you checked and what you found>"';
    case 'devops_approval':
      return 'aom devops-approval --action "<what needs approval>" --reason "<why>" --command "<command you would run>"';
    case 'phase_report':
      return 'aom phase report --summary-file <report.md> [--outstanding "<item>"]...';
    case 'phase_ready':
      return 'aom phase ready --note "<every follow-up is briefed>"';
    case 'followup_done':
      return 'aom phase followup done <n> --summary "<what you did>" [--link <url>]...';
    case 'followup_failed':
      return 'aom phase followup fail <n> --summary "<why it could not be done>"';
    case 'triage_done':
      return 'aom report triage --file <decisions.json>   # { "decisions": [ { "itemId", "action": "pass|dismiss|merge", "note"?, "into"? } ] }';
    case 'notes_done':
      return 'aom report notes --file <notes.json>   # { "notes": [ { "itemId", "note", "related"? } ] }';
    case 'signal_report':
      return 'aom report signals --file <reports.json>   # { "reports": [ { "signalId", "summary" (markdown), "annotateItemId"? } ] }';
    case 'floor_report':
      return 'aom report floor --summary-file <report.md>';
    case 'scheduled_brief':
      return 'aom report brief --summary-file <report.md>';
    case 'mail_draft_done':
      return 'aom report mail-draft --text-file <reply.txt> [--subject "<subject>"]';
    case 'mail_draft_fail':
      return 'aom report mail-draft-fail --note "<why no reply can be written>"';
    case 'spec_card_done':
      return 'aom report spec-card --file <fields.json>   # { "fields": { "<missing field key>": "<text>", ... } }; to find the repository: { "repo": "<name>", "fields": {...} } or { "split": [ { "title", "repo", "fields", "dependsOn": [1] }, ... ] } (dependsOn: a number needs that card\'s code; { "child": 1, "kind": "order" } only merges after it and is built now)';
    case 'spec_card_fail':
      return 'aom report spec-card-fail --note "<why the card cannot be specified and what the manager must say>"';
    case 'batch_done':
      return 'aom batch done --note "<the cards you created and why this split>"';
    case 'batch_ask':
      return 'aom batch ask --text "<one precise question>" --option "<answer a>" --option "<answer b>"... --recommend <n> --why "<one line>"';
    case 'batch_skip':
      return 'aom batch skip --note "<why this ticket needs no card>"';
    case 'batch_fail':
      return 'aom batch fail --note "<why this ticket cannot be turned into cards>"';
    case 'ceo_done':
      return 'aom ceo done --summary "<what you decided, recommended and left for the owner>"';
    case 'ceo_report':
      return 'aom ceo report --summary-file <report.md>';
    case 'phase_results':
      return 'aom phase results --summary-file <report.md>';
    default:
      return `aom outcome ${outcome.id} --note "<summary>"${outcome.data !== 'none' ? ' --data-file <json>' : ''}`;
  }
}

export const QUESTION_COMMAND =
  'aom question --text "<question>" --option "<answer a>" --option "<answer b>"... --recommend <n> --why "<one line>" --doing "<what you were doing>"';

/** How a question must be put so the owner can answer it without typing. */
export const QUESTION_CHOICES_NOTE =
  'A question needs at least two --option values that together cover every answer the owner can want, --recommend <n> (counting from 0) for the one you advise and --why with the reason in one line; a question without them is refused.';
