import type { VisibleEvent } from '@aom/shared';
import type { QueryClient } from '@tanstack/react-query';

type Keys = ReadonlyArray<readonly unknown[]>;

/**
 * Maps a visible event to the TanStack Query keys it makes stale (docs/ARCHITECTURE.md section 20). No client-side
 * event projection: we only refetch. Card queries are keyed by ref or id, so the whole `card` prefix is invalidated.
 */
export function keysForEvent(event: Pick<VisibleEvent, 'type' | 'streamId' | 'projectId'>): Keys {
  const kind = event.streamId.split('-')[0];
  switch (kind) {
    case 'card':
      return [
        event.projectId ? ['board', event.projectId] : ['board'],
        ['card'],
        ['agents'],
        ['digest'],
        ['intakes'],
        ['hr'],
        ['metrics'],
        // runs and notes of an interest are cards (DigestPosted, ResearchPublished, CardCreated): its list, detail and run log
        ['interests'],
        ['interest'],
        ['interest-runs'],
        ['interest-run'],
        // CardPhaseChanged and CardMergeVerified are on the card stream
        ['phases'],
        ['phase'],
        // ResearchPublished: the Research tab and the project's note count
        ['publications'],
        ['projects'],
        ['home'],
      ];
    case 'run':
      // RunEnvironmentRequested / StopRequested / Ended
      return [['runs'], ['run-plan']];
    case 'phase':
    case 'ba':
      // Phase* events and the BA's background tasks
      return [
        ['phases'],
        ['phase'],
        ['board'],
        ['desk'],
        ['card'],
        ['thread', event.streamId.slice('phase-'.length)],
        ['home'],
      ];
    case 'intake':
      return [['intakes'], ['desk'], ['card'], ['board']];
    case 'schedule':
      return [['schedules'], ['board']];
    case 'interest':
      // Interest* events (runs started, done or failed, deliveries, taste rules, archive and restore): the list, the
      // detail, the run log and the desk (a delivery puts a digest there). Their scope is the backing project.
      return [
        ['interests'],
        ['interest'],
        ['interest-runs'],
        ['interest-run'],
        ['interest-deliveries'],
        ['interest-agents'],
        ['digest'],
        ['desk'],
      ];
    case 'backlog':
      // A card shows the backlog items linked to it (BacklogItemLinked/Unlinked/Dropped).
      return [['backlog'], ['card']];
    case 'thread':
      // Card threads show on the card; chat threads have their own message list and the chat list.
      return [
        ['card'],
        ['devops'],
        // a "Scan with DevOps" request moves on (queued, running, done)
        ['run-plan'],
        ['thread', event.streamId.slice('thread-'.length)],
        ['chats'],
        ['intakes'],
      ];
    case 'desk':
      // Questions block and unblock cards; answers add ledger entries.
      return [
        ['desk'],
        ['board'],
        ['card'],
        ['ledger'],
        ['devops'],
        ['vaults'],
        ['intakes'],
        ['hr'],
        ['metrics'],
      ];
    case 'outbound':
      return [['outbound'], ['desk'], ['card']];
    case 'ledger':
      return [['ledger'], ['desk'], ['card']];
    case 'vault':
      return [['vaults']];
    case 'pack':
      return [['packs'], ['capabilities']];
    case 'shift':
      return [['card'], ['agents'], ['board'], ['hr'], ['metrics'], ['workstations'], ['home']];
    case 'agent':
      return [
        ['agents'],
        ['board'],
        ['card'],
        ['hr'],
        ['roles'],
        ['home'],
        ['setup-checklist'],
        // a move or a removed computer: the stranded computers (Move all agents) and the CEO's home
        ['agent-homes'],
        ['ceo'],
      ];
    case 'role':
    case 'workflow':
    case 'departments':
      return [['roles'], ['workflows'], ['org'], ['hr'], ['agents'], ['projects'], ['board'], ['card']];
    case 'workstation':
      return [
        ['workstations'],
        ['admin', 'workstations'],
        ['agents'],
        ['hr'],
        ['board'],
        ['card'],
        ['relay'],
        ['storage'],
        // AI sign-ins and plan choices change how many agents the plan runs at once
        ['ai-capacity'],
        // pairing, connect, AI and code sign-ins: the setup hub's steps
        ['setup-checklist'],
        ['home'],
        // a removed computer that still holds agents shows "Move all agents from this computer" right away
        ['agent-homes'],
        ['move-targets'],
        ['ceo'],
      ];
    case 'form':
      // FormPublished / FormClientLink* / FormSubmitted stream as form-<formId>
      return [['forms']];
    case 'releasedocs':
      // ReleaseDocsPrep* run events stream as releasedocs-<runId>; the ship gate shows on the desk item and the repo row.
      return [['release-docs-prep'], ['desk'], ['projects'], ['project']];
    case 'storage':
      // StorageConnection* events stream as storage-<connectionId>
      return [['storage']];
    case 'relay':
      // RelayIntegration* events (create, rotate, revoke) stream as relay-<integrationId>
      return [['relay']];
    case 'repo':
      // Repository requests (a conversion that waits for its repository): the project and the desk item change.
      return [['project'], ['projects'], ['desk'], ['board']];
    case 'project':
      return [
        ['publications'],
        ['projects'],
        ['project'],
        ['board'],
        ['project-invitations'],
        ['agents'],
        ['desk'],
        ['card'],
        // run settings and saved run plans (ProjectRunSettingsSet, RunPlanSaved)
        ['run-settings'],
        // guided deploy setup: drafts, probes, ssh reachability, observed setup
        ['deploy-setup'],
        // the Environments page: places, what runs where, the unfinished files
        ['places'],
        ['env-status'],
        ['env-unmodelled'],
        // RunPlanSaved / SetupProposalSubmitted / SetupProposalResolved: the guided run steps
        ['run-plan'],
        ['commit-as'],
        // ReleaseDocsPrepSettingsSet
        ['release-docs-prep'],
        // deploy targets and the default follow-ups live on the project stream
        ['deploy-targets'],
        ['followup-defaults'],
        ['phases'],
        ['interests'],
        ['digest'],
        ['setup-checklist'],
        ['home'],
      ];
    case 'org':
      // Organization events reach Members payload-stripped: refetch everything that depends on the organization.
      return [
        ['me'],
        ['org'],
        ['orgs'],
        ['home'],
        ['org-members'],
        ['org-invitations'],
        ['org-guests'],
        ['agents'],
        ['desk'],
        ['projects'],
        ['vaults'],
        ['hr'],
        ['roles'],
        ['reporting'],
        ['platform'],
        ['setup-checklist'],
      ];
    case 'user':
    case 'invitation':
      return [
        ['admin'],
        ['me'],
        ['reporting'],
        ['org-members'],
        ['org-invitations'],
        ['platform'],
        ['two-factor'],
      ];
    default:
      return [];
  }
}

export function invalidateForEvent(qc: QueryClient, event: VisibleEvent): void {
  for (const key of keysForEvent(event)) void qc.invalidateQueries({ queryKey: key as unknown[] });
}

/** How long a burst of events is gathered before the stale queries are refetched. */
export const INVALIDATE_WINDOW_MS = 120;

/**
 * Gathers the keys that a burst of events makes stale and invalidates each once when the window closes (a shift that
 * posts ten events refetches the board once, not ten times). `flush` runs the pending invalidation at once; `clear`
 * drops it (a full invalidation follows).
 */
export class InvalidationBatcher {
  private pending = new Map<string, readonly unknown[]>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly qc: QueryClient,
    private readonly windowMs: number = INVALIDATE_WINDOW_MS,
  ) {}

  add(event: Pick<VisibleEvent, 'type' | 'streamId' | 'projectId'>): void {
    for (const key of keysForEvent(event)) this.pending.set(JSON.stringify(key), key);
    if (this.pending.size > 0 && this.timer === undefined)
      this.timer = setTimeout(() => this.flush(), this.windowMs);
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const keys = [...this.pending.values()];
    this.pending.clear();
    for (const key of keys) void this.qc.invalidateQueries({ queryKey: key as unknown[] });
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }
}
