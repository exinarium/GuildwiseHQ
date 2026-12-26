/** Response types of the read operations of the public API (`GET /api/v1/...`). Projections: only the listed fields. */

export interface Page<T> {
  data: T[];
  /** Opaque; null at the end of the list. */
  nextCursor: string | null;
}

export interface PublicProjectSummary {
  id: string;
  key: string;
  name: string;
  status: string;
  workingBranch: string | null;
  repos: Array<{ id: string; name: string }>;
}

export interface PublicProject extends PublicProjectSummary {
  phases: Array<{ id: string; ref: string; name: string; status: string }>;
  board: { stages: string[] };
}

export interface PublicCardSummary {
  id: string;
  ref: string;
  title: string;
  status: string;
  stage: string;
  priority: number;
  repoId: string | null;
  assignee: { agentId: string; name: string } | null;
  blocked: boolean;
  updatedAt: string;
}

export interface PublicBoard {
  columns: Array<{ stage: string; label: string; cards: PublicCardSummary[]; nextCursor: string | null }>;
}

export interface PublicCard extends PublicCardSummary {
  description: string | null;
  requirements: string | null;
  acceptanceCriteria: string[];
  affectedAreas: string | null;
  constraints: string | null;
  testPlan: string | null;
  type: string;
  riskTier: string | null;
  completionAction: unknown;
  groupId: string | null;
  dependencies: Array<{ cardId: string; ref: string; title: string; status: string }>;
  blockers: Array<{ deskItemId: string; title: string }>;
  branch: string | null;
  pullRequestUrl: string | null;
  createdBy: string;
  createdAt: string;
  outsideContent: { fields: boolean; title: boolean };
  /** The other workflow fields (custom and research fields, `externalRef`, `reportPath`, ...), not the six above. */
  fields: Record<string, unknown>;
  docsNeeded: boolean;
  designNeeded: boolean;
  investigationOnly: boolean;
  /** null: follows the project setting. */
  mergeMainFirst: boolean | null;
  integrationTests: boolean | null;
  /**
   * Set while the card waits on its dependencies: on which (ref, title, kind, what is awaited: landed, review, update or
   * a decision on a cancelled card), since when, and the sentence the board shows. null: it does not wait on one.
   */
  waiting: PublicCardWaiting | null;
}

/** On what a card waits and since when (`PublicCard.waiting`). */
export interface PublicCardWaiting {
  since: string;
  reason: string;
  on: Array<{
    cardId: string;
    ref: string;
    title: string;
    kind: 'code' | 'order';
    awaited: 'landed' | 'review' | 'update' | 'decision';
    since: string;
    deskItemId?: string | undefined;
  }>;
}

export interface PublicCardThreadMessage {
  id: string;
  kind: string;
  authorKind: string;
  authorName: string | null;
  body: string;
  createdAt: string;
  outside: boolean;
  /** Set when the body was cut to the length bound; `bodyLength` is the full length. */
  truncated?: true;
  bodyLength?: number;
}

export interface PublicHandoff {
  id: string;
  stage: string;
  outcome: string;
  by: string | null;
  note: string;
  createdAt: string;
  truncated?: true;
  bodyLength?: number;
}

export interface PublicDiff {
  base: string;
  head: string;
  /** The stored diff was already cut when it was recorded. */
  truncated: boolean;
  /** More files than the response carries. */
  filesTruncated: boolean;
  files: Array<{
    path: string;
    additions: number;
    deletions: number;
    patch?: string;
    patchTruncated?: true;
  }>;
}

export interface PublicDeskItem {
  id: string;
  kind: string;
  subkind: string | null;
  title: string;
  body: string;
  bodyTruncated?: true;
  options: unknown[];
  level: string | null;
  levelReason: string | null;
  cardRef: string | null;
  projectId: string | null;
  createdAt: string;
  status: string;
  keyMayAct: boolean;
  keyRefusal: string | null;
}

/** One decided Desk item in `GET /desk/history`: what was decided and when (the web history's entry, without people). */
export interface PublicDeskHistoryEntry {
  id: string;
  kind: string;
  subkind: string | null;
  title: string;
  projectKey: string | null;
  cardRef: string | null;
  decision: string;
  decidedAt: string;
}

export interface PublicBacklogItem {
  id: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  tags: string[];
  flagged: boolean;
  source: { kind: string; operatorName?: string; cardRef?: string | null };
  linkedCards: Array<{ id: string; ref: string; status: string }>;
  createdAt: string;
}

export interface PublicCiRun {
  id: string;
  repoId: string | null;
  repoName: string;
  commit: string;
  trigger: string;
  status: string;
  requestedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  jobs: Array<{
    name: string;
    status: string;
    durationMs: number;
    failingStep: { name: string; index: number } | null;
    secrets: Array<{ name: string; supplied: boolean }>;
  }>;
}

export interface PublicCiStatus {
  repos: Array<{
    repoId: string;
    name: string;
    latest: { runId: string; commit: string; status: string; finishedAt: string | null } | null;
  }>;
  environments: Array<{ env: string; ciStatus: string | null }>;
}

export interface PublicEnvironment {
  env: string;
  production: boolean;
  live: { commit: string | null; at: string } | null;
  health: string;
  releasedBy: string;
}

export interface PublicDeployRun {
  id: string;
  env: string;
  production: boolean;
  commit: string | null;
  status: string;
  waitingFor: string | null;
  requestedBy: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface PublicDecision {
  id: string;
  what: string | null;
  why: string | null;
  how: string | null;
  undoable: boolean;
  correctable: boolean;
  cantBeUndone: boolean;
  showChangeUrl: string | null;
  at: string;
}

export interface PublicAdaReport {
  id: string;
  date: string | null;
  postedAt: string;
  fallback: boolean;
  needsYou: Array<{ actionId: string; class: string; subject: string | null }>;
  decidedForYou: PublicDecision[];
  handledByTheTeam: Array<{ id: string; title: string; outcome: string }>;
  body: string;
  bodyTruncated: boolean;
}

export const PUBLIC_BODY_MAX = 20_000;
export const PUBLIC_REPORT_BODY_MAX = 64_000;
export const PUBLIC_PATCH_MAX = 100_000;
export const PUBLIC_DIFF_FILES_MAX = 1_000;
export const BOARD_COLUMN_MAX = 50;
