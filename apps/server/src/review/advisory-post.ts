import {
  blobUrl,
  checkedList,
  DEFAULT_CHECKED,
  type FindingDisposition,
  type FindingKind,
  findingCommentBody,
  type HouseRulesNote,
  type PrReviewPostPayload,
  prReviewMarker,
  type ReviewAssessment,
  renderAssessment,
  renderReviewSummary,
  reviewHeadMarker,
  type SummaryFinding,
  sameFinding,
} from '@aom/shared';

/** GitHub refuses a review body over 65,536 characters. */
const BODY_LIMIT = 60_000;

export interface AdvisoryFinding {
  findingId: string;
  path: string;
  line: number | null;
  anchored: boolean;
  severity: 'high' | 'medium' | 'low';
  title: string;
  body: string;
  kind: FindingKind;
  secondOpinion: boolean;
  secondOpinionReason: string | null;
  disposition?: FindingDisposition;
}

export interface AdvisoryOptions {
  kinds?: readonly FindingKind[] | undefined;
  houseRules?: HouseRulesNote | null | undefined;
}

export interface EarlierFinding {
  findingId: string;
  path: string;
  line: number | null;
  title: string;
  commentId: number | null;
}

/**
 * The new findings that repeat an earlier finding still open on the pull request: they are never posted again. Returns
 * the id of each repeat and the earlier finding it repeats. Pure.
 */
export function repeatsOfEarlier(
  found: ReadonlyArray<Pick<AdvisoryFinding, 'findingId' | 'path' | 'line' | 'title'>>,
  earlier: ReadonlyArray<Pick<EarlierFinding, 'findingId' | 'path' | 'line' | 'title'>>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of found) {
    const hit = earlier.find((e) => sameFinding(f, e));
    if (hit) out.set(f.findingId, hit.findingId);
  }
  return out;
}

/**
 * The advisory review of a round, for a runner that takes it (`pr-review-followup:1`): the rendered summary (what the
 * change does, what was checked, worth a second look, counts per kind, the findings by kind, and on a follow-up what
 * changed and what was closed), each finding's inline comment with its marker, the head marker, and the earlier
 * findings to mark fixed. Only posted findings go out; held-back and merged ones stay out. Pure.
 */
export function buildAdvisoryPost(
  round: {
    roundId: string;
    summary: string;
    headSha: string;
    baseSha: string;
    /** The round's intent assessment; absent (an older runner): no assessment sections and the default checks. */
    assessment?: ReviewAssessment | null;
  },
  spec: {
    projectId: string;
    projectRepoId: string;
    remoteUrlNormalized: string;
    prNumber: number;
    baseRef: string;
  },
  findings: AdvisoryFinding[],
  followUp?: {
    sinceSha: string;
    rewritten: boolean;
    stillOpen: number;
    closed: Array<EarlierFinding & { note: string }>;
  },
  /** The repository's posted kinds and the REVIEW.md the run read; absent: today's summary. */
  options?: AdvisoryOptions,
): PrReviewPostPayload {
  const chosen = findings.filter((f) => f.disposition === undefined || f.disposition === 'posted');
  const headMarker = reviewHeadMarker(round.headSha);
  const view: SummaryFinding[] = chosen.map((f) => ({
    findingId: f.findingId,
    kind: f.kind,
    severity: f.severity,
    title: f.title,
    path: f.path,
    line: f.line,
    anchored: f.anchored && f.line !== null,
    body: f.body,
    secondOpinion: f.secondOpinion,
    secondOpinionReason: f.secondOpinionReason,
    url: blobUrl(spec.remoteUrlNormalized, round.headSha, f.path, f.line),
  }));
  const summary = renderReviewSummary({
    whatItDoes: round.summary,
    findings: view,
    ...(round.assessment
      ? { checked: checkedOf(round.assessment), sections: renderAssessment(round.assessment) }
      : {}),
    ...(options?.kinds || options?.houseRules
      ? {
          checked: checkedList({
            base: round.assessment ? checkedOf(round.assessment) : DEFAULT_CHECKED,
            ...(options.kinds ? { kinds: options.kinds } : {}),
            houseRules: options.houseRules ?? null,
          }),
          ...(options.kinds ? { kinds: options.kinds } : {}),
        }
      : {}),
    roundMarker: prReviewMarker(round.roundId),
    headMarker,
    ...(followUp
      ? {
          followUp: {
            sinceSha: followUp.sinceSha,
            rewritten: followUp.rewritten,
            stillOpen: followUp.stillOpen,
            closed: followUp.closed.map((c) => ({
              title: c.title,
              path: c.path,
              line: c.line,
              note: c.note,
            })),
          },
        }
      : {}),
  });
  const fixed = (followUp?.closed ?? []).flatMap((c) =>
    c.commentId ? [{ findingId: c.findingId, commentId: c.commentId, sha: round.headSha, note: c.note }] : [],
  );
  return {
    runId: round.roundId,
    spec: {
      runId: round.roundId,
      projectId: spec.projectId,
      projectRepoId: spec.projectRepoId,
      remoteUrlNormalized: spec.remoteUrlNormalized,
      prNumber: spec.prNumber,
      headSha: round.headSha,
      baseSha: round.baseSha,
      baseRef: spec.baseRef,
    },
    summary: fitBody(summary),
    headMarker,
    ...(fixed.length ? { fixed } : {}),
    findings: chosen.map((f) => {
      // the poster writes `**title**` and then this body, which together read as `findingCommentBody`
      const body = findingCommentBody(f).split('\n\n').slice(1).join('\n\n');
      const withLine = f.line && !f.anchored ? `Line ${f.line}, outside the changed lines.\n\n${body}` : body;
      return {
        findingId: f.findingId,
        finding: {
          path: f.path,
          ...(f.anchored && f.line ? { line: f.line, side: 'RIGHT' as const } : {}),
          title: `[${f.severity} · ${f.kind}] ${f.title}`.slice(0, 200),
          body: withLine.slice(0, 10_000),
        },
      };
    }),
  };
}

/** What a review with an assessment checked: the intent always, the criteria when there were any, then the defaults. */
export function checkedOf(a: ReviewAssessment): string[] {
  return ['intent', ...(a.criteria.length > 0 ? ['criteria'] : []), ...DEFAULT_CHECKED];
}

/**
 * The advisory review of a merged commit range that has no pull request: the same summary, posted as a commit comment
 * on the merged (head) commit. No inline comments and no fixed marks (a commit comment is never edited). Pure.
 */
export function buildCommitRangePost(
  round: {
    roundId: string;
    summary: string;
    headSha: string;
    baseSha: string;
    assessment?: ReviewAssessment | null;
  },
  spec: { projectId: string; projectRepoId: string; remoteUrlNormalized: string; baseRef: string },
  findings: AdvisoryFinding[],
  options?: AdvisoryOptions,
): PrReviewPostPayload {
  const pr = buildAdvisoryPost(round, { ...spec, prNumber: 1 }, findings, undefined, options);
  return {
    ...pr,
    spec: { ...pr.spec, prNumber: 0 },
    findings: [],
    target: { kind: 'commit', sha: round.headSha },
  };
}

/** Keeps the summary under the host's limit; the markers at its end always stay. */
function fitBody(summary: string): string {
  if (summary.length <= BODY_LIMIT) return summary;
  const at = summary.lastIndexOf('\n\n<!-- review-run:');
  const tail = at >= 0 ? summary.slice(at) : '';
  return `${summary.slice(0, BODY_LIMIT - tail.length - 20)}\n\n…${tail}`;
}
