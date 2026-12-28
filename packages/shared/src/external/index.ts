import { z } from 'zod';
import { ExternalSystem } from '../events/intake.ts';
import { OutboundKind } from '../events/outbound.ts';
import { type TrackerApp, TrackerAppSchema } from '../repo/post-as.ts';
import type { RunnerCommandFor } from '../security/runner-command.ts';

/**
 * External systems (docs/SPEC.md "External systems boundary"; docs/ARCHITECTURE.md section 16.5). Company systems such as
 * Jira are clients of the organization: inbound is read-only (the BA reads a ticket during intake and keeps its key on
 * the card) and every outbound write needs the manager's approval. Credentials live only on workstations, so adapters run
 * on the runner. M7 implements `readSource` (Jira through the agent's Jira skill, GitHub through `gh`); M8 implements
 * `postApproved` against this same interface (GitHub through `gh`, Jira through REST with the token in the runner config).
 */

/** A ticket: Jira `ABC-123`, or a GitHub issue `owner/repo#12`. */
export const ExternalRefSchema = z.object({
  system: ExternalSystem,
  /** `ABC-123` (Jira) or `owner/repo#12` (GitHub). */
  key: z.string().min(1).max(200),
  /** The ticket's URL when the manager pasted one. */
  url: z.string().optional(),
});
export type ExternalRef = z.infer<typeof ExternalRefSchema>;

const JIRA_KEY = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/;
const GITHUB_SHORT = /\b([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)#(\d+)\b/;
const GITHUB_URL =
  /https?:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)\/(?:issues|pull)\/(\d+)/;
const JIRA_URL = /https?:\/\/[^\s/]+\/browse\/([A-Z][A-Z0-9]{1,9}-\d+)/;

/** Finds the ticket a piece of pasted text refers to (a URL, `owner/repo#12` or `ABC-123`), or null. */
export function parseExternalRef(text: string): ExternalRef | null {
  const gh = GITHUB_URL.exec(text);
  if (gh) return { system: 'github', key: `${gh[1]}#${gh[2]}`, url: gh[0] };
  const jiraUrl = JIRA_URL.exec(text);
  if (jiraUrl) return { system: 'jira', key: jiraUrl[1] as string, url: jiraUrl[0] };
  const short = GITHUB_SHORT.exec(text);
  if (short) return { system: 'github', key: `${short[1]}#${short[2]}` };
  const jira = JIRA_KEY.exec(text);
  if (jira) return { system: 'jira', key: jira[1] as string };
  return null;
}

/** `owner/repo#12` -> `{ repo: 'owner/repo', number: 12 }`; null for anything else. */
export function parseGithubKey(key: string): { repo: string; number: number } | null {
  const m = /^([^/\s]+\/[^#\s]+)#(\d+)$/.exec(key);
  return m ? { repo: m[1] as string, number: Number(m[2]) } : null;
}

/** What `readSource` returns: the ticket as the BA reads it (never written back automatically). */
export const ExternalSourceSchema = z.object({
  ref: ExternalRefSchema,
  title: z.string(),
  body: z.string(),
  status: z.string().optional(),
  labels: z.array(z.string()).default([]),
  url: z.string().optional(),
  comments: z
    .array(z.object({ author: z.string().optional(), body: z.string(), at: z.string().optional() }))
    .default([]),
});
export type ExternalSource = z.infer<typeof ExternalSourceSchema>;

export const OutboundDraftKind = OutboundKind;
export type OutboundDraftKind = z.infer<typeof OutboundDraftKind>;

/** A draft the manager approved (possibly edited): `body` is the final text, posted as it is. */
export const ApprovedDraftSchema = z.object({
  draftId: z.uuid(),
  ref: ExternalRefSchema,
  kind: OutboundDraftKind,
  body: z.string().min(1),
});
export type ApprovedDraft = z.infer<typeof ApprovedDraftSchema>;

export const PostResultSchema = z.object({ externalRef: z.string().optional() });
export type PostResult = z.infer<typeof PostResultSchema>;

/** Thrown by adapter operations a milestone has not built yet. */
export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`${what} is not implemented yet`);
    this.name = 'NotImplementedError';
  }
}

/** Per call context for an adapter. `app`: the GitHub App to act as; adapters of other systems ignore it. */
export interface AdapterCallContext {
  app?: TrackerApp;
}

/**
 * One external system, as seen from the runner of the workstation that holds its credentials.
 * `readSource(ref)` reads a ticket; `postApproved(draft)` posts a manager-approved draft, exactly as approved.
 */
export interface ExternalAdapter {
  readonly system: ExternalSystem;
  readSource(ref: ExternalRef, ctx?: AdapterCallContext): Promise<ExternalSource>;
  postApproved(draft: ApprovedDraft, ctx?: AdapterCallContext): Promise<PostResult>;
  /**
   * Optional: has this draft's text already been posted to the ticket? Used on a retry after an ambiguous failure
   * (a timeout, a crash after sending) so the same update is never posted twice.
   */
  findPosted?(draft: ApprovedDraft, ctx?: AdapterCallContext): Promise<PostResult | null>;
}

/**
 * The provider-neutral Jira skill (vault `skills/jira.md`, also embedded in the BA's intake instructions): how the BA
 * reads a Jira ticket with whatever Jira tool the agent's runtime offers (an MCP server, a CLI, the REST API). `cmd`
 * builds the workstation's own runner command.
 */
export const JIRA_SKILL_PATH = 'skills/jira.md';
export function jiraSkillMd(cmd: RunnerCommandFor): string {
  return `# Skill: read a Jira ticket

Use this to read one Jira ticket during intake. It is read-only: never create, edit, comment on or transition a ticket. Your shell has no network, so you read through the workstation's own Jira connection.

1. Read the ticket: \`aom source read --ref <KEY>\` prints the fields (summary, type, status, priority, labels, components, reporter), the description, the comments and the links (blocks, is blocked by, relates to, the parent epic). Attachments: \`aom source attachments <KEY>\` lists them and \`aom source attachment <KEY> --all\` downloads them into your scratch directory.
2. If the runner says Jira is not connected, ask the manager to run \`${cmd('jira-connect')}\` on this workstation. Do not ask for credentials. Only if that cannot be done, fall back to the Atlassian MCP server when your runtime offers one.
3. Linked issues and the parent epic feed the dependency graph: read them with the same command.
4. Note the Jira project key (the part before the dash). It usually identifies the Guildwise HQ project.
5. If the ticket cannot be read (no connection, no access), say so plainly in the conversation; never invent ticket content.
6. Store the ticket key in the card's \`externalRef\` field. Quote the ticket in the card's context; do not paste secrets.
`;
}

export * from './leak-check.ts';

/**
 * Payload of the `outbound.post` runner command: an approved draft, for the workstation of the card's owner (the only
 * place the owner's Jira and GitHub credentials exist). `agentNames` are the organization's agents: the runner scrubs
 * the text against them once more before posting.
 */
export const OutboundPostPayloadSchema = z.object({
  draftId: z.uuid(),
  cardId: z.uuid(),
  cardRef: z.string(),
  ref: ExternalRefSchema,
  kind: OutboundDraftKind,
  /** The final, approved text, posted exactly as it is. */
  body: z.string().min(1),
  agentNames: z.array(z.string()).default([]),
  /** The project's GitHub App, only for a GitHub issue of a project with a github.com app selected; absent otherwise. */
  trackerApp: TrackerAppSchema.optional(),
});
export type OutboundPostPayload = z.infer<typeof OutboundPostPayloadSchema>;

/** The runner's `command.result` for `outbound.post`. `ok:false` is a refusal or failure, with the reason in `error`. */
export const OutboundPostResultSchema = z.object({
  ok: z.boolean(),
  /** URL or id the system returned. */
  externalRef: z.string().optional(),
  error: z.string().optional(),
  /** The runner had already posted this draft (a retry): nothing was sent again. */
  duplicate: z.boolean().optional(),
});
export type OutboundPostResult = z.infer<typeof OutboundPostResultSchema>;
