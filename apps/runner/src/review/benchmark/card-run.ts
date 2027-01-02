import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import {
  type IpcReportRequest,
  type IpcReportResponse,
  type IpcRpcRequest,
  type IpcRpcResponse,
  isTerminalReport,
  type PrReviewRunResult,
  type Usage,
} from '@aom/shared';
import type { RuntimeAdapter, RuntimeEvent, RuntimeSession } from '../../adapters/types.ts';
import { cardPayload } from '../../devops/requests.ts';
import { IpcServer } from '../../ipc/server.ts';
import type { RunnerPaths } from '../../paths.ts';
import { ensureSandbox, sandboxEnv } from '../../sandbox/sandbox.ts';
import { issueShiftCredential } from '../../session/shift-credential.ts';
import { reviewReportRefusal } from '../../shifts/review-report-rules.ts';
import type { BenchmarkLease } from '../benchmark-lease.ts';
import {
  BENCH_CARD_AGENT,
  buildCardReviewBrief,
  cardReviewAgent,
  cardReviewTexts,
  cardShiftStart,
  type ParsedCard,
} from './card-brief.ts';
import { asRunResult, type CardVerdict, findingsFromCardReview } from './card-findings.ts';
import { type CardStagedCase, cardCheckoutPath, checkoutCard } from './card-stage.ts';
import { sha256 } from './fingerprint.ts';
import { rawTextOf } from './tee.ts';

/** The commit identity of the card reviewer's sandbox (neutral, never a real person). */
export const BENCH_CARD_IDENTITY = { name: BENCH_CARD_AGENT.name, email: 'morgan@example.com' };

export interface CardSampleInput {
  adapter: RuntimeAdapter;
  ipc: IpcServer;
  paths: RunnerPaths;
  runtime: string;
  model: string;
  card: ParsedCard;
  staged: CardStagedCase;
  /** The opaque name of the case (the neutral remote). */
  opaque: string;
  /** The sample's output folder. */
  dir: string;
  /** This run's own checkout root (createCheckoutRoot); the sample's checkout goes under it. */
  checkoutRoot: string;
  /** The benchmark's lease: the sample's run and agent ids are added before anything is created for them. */
  lease?: Pick<BenchmarkLease, 'add'>;
  /** Aborting stops the running review (as the time limit does); the checkout is still removed. */
  signal?: AbortSignal;
  /** The Review stage's limit (production: the stage's maxShiftMinutes). */
  timeoutMs?: number;
  now: () => Date;
  log: (line: string) => void;
}

export interface CardSampleOutcome {
  runId: string;
  result: PrReviewRunResult;
  events: RuntimeEvent[];
  decision: 'approve' | 'changes' | null;
  risk: string | null;
  /** Why the sample has no verdict (no_verdict, question, error), or null. */
  noVerdict: string | null;
}

interface Captured {
  verdict: CardVerdict | null;
  refused: { report: unknown; error: string }[];
  comments: unknown[];
  question: unknown | null;
  rpcs: { method: string; params: unknown }[];
}

/** Starts the run-local `aom` channel (TCP and Unix socket); stop it when the run ends. */
export async function startCardIpc(): Promise<IpcServer> {
  const ipc = new IpcServer();
  await ipc.start();
  await ipc.startSocket();
  return ipc;
}

/**
 * One card Review shift over one case: the brief from the production workflow stage and reviewer role, the texts from
 * the production renderers, the reviewer's own permissions and sandbox, a fresh checkout of the card branch, and the
 * real `adapter.start`. `aom review` comes back over a local IPC handler that refuses what the board refuses.
 */
export async function runCardReviewSample(i: CardSampleInput): Promise<CardSampleOutcome> {
  const runId = randomUUID();
  const agentId = randomUUID();
  // named in the benchmark lease before the agent folder and the session env exist (a runner restart keeps them)
  i.lease?.add({ runIds: [runId], agentIds: [agentId] });
  // The sample's own agent folder goes however the sample ends (verdict, failure, time limit, an agent killed with
  // SIGKILL, a setup that throws), and also when the benchmark process exits at once on a second signal. Only
  // agents/<agentId> of this sample: never its parent or another sample's folder. A removal failure is logged and never
  // changes the sample's outcome. (A benchmark killed with SIGKILL runs no code: the runner removes the agent ids of
  // its dead lease at its next start, see sweepDeadLeaseAgents.)
  const agentDir = i.paths.agentDir(agentId);
  const dropAgent = () => removeQuietly(agentDir, i.log, "the sample's agent folder");
  process.once('exit', dropAgent);
  try {
    return await runSample(i, runId, agentId);
  } finally {
    process.removeListener('exit', dropAgent);
    dropAgent();
  }
}

/** Removes a folder (a symlink inside it is removed as a link, never followed); a failure is only logged. */
function removeQuietly(path: string, log: (line: string) => void, what: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (err) {
    log(`could not remove ${what} ${path}: ${String(err).slice(0, 300)}`);
  }
}

async function runSample(i: CardSampleInput, runId: string, agentId: string): Promise<CardSampleOutcome> {
  const at = i.now().toISOString();
  const brief = buildCardReviewBrief({
    ref: i.staged.ref,
    card: i.card,
    headSha: i.staged.headSha,
    evidence: i.staged.evidence,
    runId,
    at,
  });
  const agent = cardReviewAgent({ agentId, runtime: i.runtime, model: i.model });
  const msg = cardShiftStart({ brief, branch: i.staged.branch, agent, at });
  const texts = cardReviewTexts(msg, i.staged.baseSha);
  const timeoutMs = i.timeoutMs ?? brief.shift.maxShiftMinutes * 60_000;
  const write = (name: string, data: string) => writeFileSync(join(i.dir, name), data);
  write('brief.json', `${JSON.stringify(brief, null, 2)}\n`);
  write('instructions.md', texts.instructions);
  write('prompt.md', texts.prompt);
  write(
    'texts.json',
    `${JSON.stringify({ instructionsSha256: sha256(texts.instructions), promptSha256: sha256(texts.prompt) }, null, 2)}\n`,
  );

  const cap: Captured = { verdict: null, refused: [], comments: [], question: null, rpcs: [] };
  const events: RuntimeEvent[] = [];
  const started = Date.now();
  const checkoutPath = cardCheckoutPath(i.checkoutRoot, i.staged.ref);
  let session: RuntimeSession | undefined;
  let timedOut = false;
  let failure: string | null = null;
  // a fresh agent id per run: no one else uses its scratch
  const sb = await ensureSandbox(i.paths, agentId, 'reviewer', BENCH_CARD_IDENTITY, undefined, {
    keepScratchGit: false,
  });
  const cred = issueShiftCredential(
    { ipc: i.ipc, runnerRoot: i.paths.root },
    {
      sessionId: runId,
      handler: {
        report: async (req: IpcReportRequest): Promise<IpcReportResponse> => {
          const r = req.report;
          if (r.kind === 'comment') {
            cap.comments.push(r);
            return { accepted: true, message: 'Recorded.' };
          }
          if (cap.verdict || cap.question) return { accepted: false, message: '', error: 'already reported' };
          if (r.kind === 'outcome') {
            const known = brief.shift.outcomes.some((o) => o.id === r.outcomeId);
            const refusal = known
              ? reviewReportRefusal({
                  roleKey: agent.roleKey,
                  stage: brief.shift.stage,
                  outcomes: brief.shift.outcomes,
                  report: r,
                  data: r.data,
                })
              : `"${r.outcomeId}" is not an outcome of this stage`;
            if (refusal) {
              cap.refused.push({ report: r, error: refusal });
              return { accepted: false, message: '', error: refusal };
            }
            cap.verdict = {
              outcomeId: r.outcomeId,
              note: r.note,
              data: (r.data ?? {}) as CardVerdict['data'],
            };
            return { accepted: true, message: 'Recorded. Finish now; do not make further changes.' };
          }
          if (isTerminalReport(r)) {
            cap.question = r;
            return { accepted: true, message: 'Recorded. Finish now; do not make further changes.' };
          }
          cap.comments.push(r);
          return { accepted: true, message: 'Recorded.' };
        },
        rpc: async (req: IpcRpcRequest): Promise<IpcRpcResponse> => {
          cap.rpcs.push({ method: req.method, params: req.params });
          if (req.method === 'card.get' && !req.params.ref) return { ok: true, result: cardPayload(msg) };
          if (req.method === 'ledger.search') return { ok: true, result: { entries: [] } };
          return { ok: false, error: `${req.method} is not available` };
        },
      },
    },
  );
  try {
    if (i.signal?.aborted) throw new Error('interrupted before the review started');
    await checkoutCard(i.staged, i.opaque, checkoutPath);
    await i.adapter.writeInstructions(sb, texts.instructions);
    session = await i.adapter.start({
      shiftId: runId,
      prompt: texts.prompt,
      instructionsMarkdown: texts.instructions,
      cwd: checkoutPath,
      sandbox: sb,
      agent,
      env: {
        ...sandboxEnv(sb, undefined, undefined, BENCH_CARD_IDENTITY),
        ...cred.env,
        AOM_WORKDIR: checkoutPath,
        PATH: `${i.paths.bin}${delimiter}${process.env.PATH ?? ''}`,
      },
      addDirs: [],
      readDirs: [],
      maxShiftMinutes: brief.shift.maxShiftMinutes,
      kind: 'card',
    });
    const s = session;
    const timer = setTimeout(() => {
      timedOut = true;
      void s.stop('time limit');
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      void s.stop('interrupted');
    };
    i.signal?.addEventListener('abort', onAbort, { once: true });
    if (i.signal?.aborted) onAbort();
    try {
      for await (const ev of s.events()) events.push(ev);
    } finally {
      clearTimeout(timer);
      i.signal?.removeEventListener('abort', onAbort);
    }
    if (i.signal?.aborted && !cap.verdict) failure ??= 'interrupted';
  } catch (err) {
    failure = String(err).slice(0, 400);
  } finally {
    cred.revoke();
  }

  let usage: Usage | null = null;
  try {
    usage = session?.usage() ?? null;
  } catch {
    usage = null;
  }
  const durationMs = Date.now() - started;
  let result: PrReviewRunResult;
  let noVerdict: string | null = null;
  try {
    if (cap.verdict) {
      const files = execFileSync('git', ['ls-files'], { cwd: checkoutPath, encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
      const findings = findingsFromCardReview(cap.verdict, { files, checkout: checkoutPath });
      write('findings.json', `${JSON.stringify(findings, null, 2)}\n`);
      result = asRunResult(findings, {
        headSha: i.staged.headSha,
        baseSha: i.staged.baseSha,
        durationMs,
        summary: cap.verdict.note,
        usage,
      });
    } else if (timedOut) {
      result = { outcome: 'timeout', durationMs, phase: 'review' };
    } else {
      noVerdict = failure ? 'error' : cap.question ? 'question' : 'no_verdict';
      const why =
        failure ??
        (cap.question
          ? 'the reviewer asked a question instead of a verdict'
          : (cap.refused.at(-1)?.error ?? 'the shift ended without aom review'));
      result = {
        outcome: 'failed',
        durationMs,
        code: noVerdict === 'error' ? 'error' : 'bad_output',
        error: `${noVerdict}: ${why}`.slice(0, 400),
        retryable: false,
      };
    }
  } finally {
    rmSync(checkoutPath, { recursive: true, force: true });
    // the agent folder itself is removed by runCardReviewSample, whatever happens here
    removeQuietly(sb.tmp, i.log, "the sample's temporary folder");
  }
  write(
    'report.json',
    `${JSON.stringify({ verdict: cap.verdict, refused: cap.refused, question: cap.question, comments: cap.comments, rpcs: cap.rpcs }, null, 2)}\n`,
  );
  write('run-result.json', `${JSON.stringify(result, null, 2)}\n`);
  write('final.txt', rawTextOf(events));
  write('events.jsonl', events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''));
  const decision =
    cap.verdict?.outcomeId === 'approve' || cap.verdict?.outcomeId === 'changes'
      ? cap.verdict.outcomeId
      : null;
  const risk = typeof cap.verdict?.data.risk === 'string' ? cap.verdict.data.risk : null;
  return { runId, result, events, decision, risk, noVerdict };
}

/** Makes the sample folder. */
export const sampleDir = (out: string, rel: string): string => {
  const dir = join(out, rel);
  mkdirSync(dir, { recursive: true });
  return dir;
};
