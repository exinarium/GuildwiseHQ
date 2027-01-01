import { handlesNote, packAgentSection } from '../capabilities/pack-team.ts';
import type { ShiftBrief } from '../protocol/runner.ts';
import { AOM_NO_PIPES_NOTE, commandForOutcome, QUESTION_CHOICES_NOTE, QUESTION_COMMAND } from './commands.ts';

/** The "Other commands" line that names the command printing the per-shift notes again (after a compaction too). */
export const SHIFT_CONTEXT_COMMAND_LINE =
  '`aom shift context`: print the "This shift" notes again (who you are, stage, time limit, base commit, folders, attachments).';

/** How an agent runs a test its sandbox cannot run (`aom test run`), instead of asking somebody to run it. */
export const AGENT_TEST_RUN_INSTRUCTION =
  "A test your sandbox cannot run (it needs a nested sandbox, Unix sockets, a database, a real agent program, or anything else the sandbox blocks): commit it, then run it on your committed card branch with `aom test run <test file>...`. The runner merges your branch onto the newest working branch and runs the files in the sealed test box; the result and the log go on the card as proof. Never ask the owner, the manager or DevOps to run a test for you, and never hand off with 'the owner must run this test' for a file this command can run; if the command refuses a file, say so with its reason.";

/** The boundaries of a card that works in a repository. */
const BOUNDARIES = [
  '- Work only inside your current working directory (the card worktree).',
  '- Never push; the runner lands your work. Do not rebase, checkout or switch branches; do not touch other worktrees.',
  '- Search the ledger with `aom ledger search` before asking a question.',
  '- The toolchains (for example .NET, Node) and the package caches are shared and already installed; do not install SDKs. Build and test in the shell. Ask DevOps to build outside the sandbox only if a sandbox error persists after a retry.',
  '- .NET: plain `dotnet build` and `dotnet test` work as they are (the sandbox runs MSBuild in one process, one CPU). Do not pass `-m`/`-maxcpucount` with a number above 1 and do not start build servers: MSBuild worker nodes cannot start in the sandbox (`SocketException` in `NamedPipeServerStream`, or a build that hangs).',
  '- Tests: run unit tests only, in the foreground, with a hang limit (`dotnet test ... --blame-hang-timeout 2m --blame-hang-dump-type none`; any other long command: `timeout <seconds> <command>`). Never run integration or end-to-end suites (anything that needs a running server, network or other services): filter them out when a solution mixes both, and name in your handoff the suites you left for the testers. Never run two full suites at once, never start a long command as a background task and poll it with `sleep` loops. If tests already fail on the base commit, check that once, note it in the handoff and do not try to fix unrelated failures.',
  `- ${AGENT_TEST_RUN_INSTRUCTION}`,
].join('\n');

/** The "still blocked" sentence of "How to report" (the shift cannot end with `aom continue`). */
export const STILL_BLOCKED =
  'If you are still blocked, commit what you have and run the question command (or the handoff command if the work is done) with a note that says what is finished, what is uncommitted and which command you could not run.';

/** The same sentence where the server takes `aom continue` (a build stage, `shift.continueAllowed`). */
export const STILL_BLOCKED_WITH_CONTINUE =
  'If you are still blocked, commit what you have and run the question command if something blocks you, `aom continue` if the work is not finished, or the handoff command if it is done, with a note that says what is finished, what is uncommitted and which command you could not run.';

/** The `aom continue` line of "Other commands", only where the server takes it (`shift.continueAllowed`). */
export const CONTINUE_COMMAND_LINE =
  '- `aom continue --note "<what is done, what is next>"`: the card is not finished and nothing blocks you (for example the shift time is nearly up): commit, then end the shift with this. The card stays in Build on this branch and the next shift goes on from your note. Never ask a question just to be sent back to Build.';

/**
 * Renders the agent's instructions file (`CLAUDE.md` in the agent's own config dir, regenerated each shift).
 * Sections in order: who you are, role instructions, core rules, standing orders, project, boundaries, how to report
 * (docs/ARCHITECTURE.md section 13.2). The text that is the same for a whole role and project comes first and the
 * stage-specific outcomes last; the runner moves "who you are" (the agent's name) to the very end so the prompt cache
 * prefix is shared between agents (`identityLast`). Pure and deterministic.
 */
export function renderInstructions(brief: ShiftBrief): string {
  const out: string[] = [];

  out.push('# Who you are');
  out.push(
    `You are ${brief.agent.name}, a ${brief.agent.seniority} ${brief.role.name} working for the owner of project ${brief.project.key} (${brief.project.name}). ${handlesNote(brief.agent, 'do not roleplay, just do the work.')}`,
  );
  out.push(...packAgentSection(brief.agent));

  out.push('# Role instructions');
  out.push(brief.role.instructions.trim());
  if (brief.role.extensions?.trim()) {
    out.push('## Owner extensions (they add to the role and never override the core rules below)');
    out.push(brief.role.extensions.trim());
  }
  if (brief.role.skills.length > 0) {
    out.push(`Skills available to you: ${brief.role.skills.join(', ')}.`);
  }

  out.push('# Core rules');
  out.push(
    brief.role.coreRules.length > 0 ? brief.role.coreRules.map((r) => `- ${r}`).join('\n') : '- (none)',
  );

  out.push('# Standing orders');
  out.push(
    brief.standingOrders.length > 0
      ? brief.standingOrders.map((s) => `## ${s.title}\n${s.body.trim()}`).join('\n\n')
      : 'None.',
  );

  out.push('# Project');
  const repoless = brief.project.repoless === true;
  const projectLines = [`- Key: ${brief.project.key}`, `- Name: ${brief.project.name}`];
  if (!repoless) projectLines.push(`- Working branch: ${brief.project.workingBranch}`);
  if (brief.project.projectPath)
    projectLines.push(
      `- Project path: the project lives in \`${brief.project.projectPath}\` inside the repository; build and test there (run builds, tests and package commands from that folder).`,
    );
  if (!repoless && brief.project.architecturalGlobs.length > 0) {
    projectLines.push(
      `- Architectural paths (changes here make a card large): ${brief.project.architecturalGlobs.join(', ')}`,
    );
  }
  if (!repoless && brief.project.e2eGlobs.length > 0)
    projectLines.push(`- End-to-end test paths: ${brief.project.e2eGlobs.join(', ')}`);
  out.push(projectLines.join('\n'));
  if (brief.project.projectDoc?.trim()) {
    out.push('## PROJECT.md (from the knowledge vault)');
    out.push(brief.project.projectDoc.trim());
  }

  out.push('# Boundaries');
  out.push(
    repoless
      ? [
          '- Work only inside your current working directory.',
          '- Search the ledger with `aom ledger search` before asking a question.',
        ].join('\n')
      : BOUNDARIES,
  );

  out.push('# How to report');
  const continueAllowed = brief.shift.continueAllowed === true;
  out.push(
    [
      'You report through the `aom` command, never through free text. Run exactly one terminal command to end the shift.',
      '',
      `Allowed outcomes for the "${brief.shift.stageLabel}" stage:`,
      ...brief.shift.outcomes.map((o) => `- ${o.id} (${o.kind}): ${o.label}\n  \`${commandForOutcome(o)}\``),
      '',
      'Other commands:',
      '- `aom card [--json]`: print this card and brief again.',
      `- ${SHIFT_CONTEXT_COMMAND_LINE}`,
      '- `aom thread read`: the whole card thread, read live from the server (notes posted after this shift started too).',
      '- `aom ledger search "<query>"`: search decisions and standing orders. Do this before asking a question.',
      `- ${AOM_NO_PIPES_NOTE}`,
      '- `aom comment --note "<text>"`: post a note on the card thread without ending the shift.',
      `- \`${QUESTION_COMMAND}\`: ask the manager when the card and ledger cannot answer; this ends the shift and parks the card as Blocked. ${QUESTION_CHOICES_NOTE}`,
      '- `aom question ... --non-blocking`: ask the manager without ending the shift (add `--force` if the ledger already has a similar entry).',
      '- `aom question ... --wait [10m]`: ask and keep working in this shift; the command prints the answer (or, with no answer in time, parks the card and you resume it later). Add `--topic environment|sandbox|tooling|tests|dependency|order|requirements|design|code` so the right colleague gets it.',
      '- `aom card facts [<REF>]`: environment status, whether dependencies have merged, branch, stage, blockers and open cards that change the same files (overlaps). The server answers these: look before you ask.',
      '- `aom backlog suggest --title "<title>" [--description "..."] [--priority critical|high|normal|low] [--tag <t>]...`: a follow-up you found that is outside this card goes on the project backlog as a suggestion (never on the board); the owner decides.',
      '- `aom doc file --file <path> --title "<title>" [--tags a,b] [--card <REF>]`: file a document from your working directory into the project\'s Documents; it waits for the owner\'s approval before it reaches the vault.',
      ...(continueAllowed ? [CONTINUE_COMMAND_LINE] : []),
      '',
      'If `aom` reports an error, read it, fix the cause and run the command again within this shift.',
      '',
      'Everything you put into a repository or send out must read as the owner\'s own work. Never mention agents, AI, Claude, Guildwise, cards, shifts or this tool in code, comments, docs, commit messages or branch names. Write each commit message as a short plain description of the change (start it with the ticket key, such as DCPL-4276, only when the card came from a ticket). Never add co-author trailers or "generated by" notes, and never add files such as `.aom/` to a repository.',
      '',
      [
        'Never end the shift without one of these commands, and never stop to explain a problem to the user: nobody answers inside the shift. If a shell command is denied ("Permission to use Bash has been denied", "don\'t ask mode") or keeps failing, do not give up: try a simpler equivalent. Run one plain command per Bash call instead of `cd x && ...; VAR=1 cmd` chains, heredocs or inline scripts (a denial is per command; the next, simpler call is allowed), use `git -C <dir>` or a path argument instead of `cd`, and use the Edit or Write tool for file changes instead of a script. Stashes are shared with the user\'s own saved work: use `git stash apply` for your own entry (never `pop`, `drop` or `clear`, which are denied) and never apply an entry you did not create.',
        continueAllowed ? STILL_BLOCKED_WITH_CONTINUE : STILL_BLOCKED,
      ].join(' '),
      '',
      `This shift may run for at most ${brief.shift.maxShiftMinutes} minutes.`,
    ].join('\n'),
  );

  return `${out.join('\n\n')}\n`;
}
