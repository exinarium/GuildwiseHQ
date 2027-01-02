import type { FastifyBaseLogger } from 'fastify';
import type { SocialClient } from './blog/social-client.ts';
import type { BrowserGateway } from './browser-gateway/gateway.ts';
import type { CheckRunLookup } from './ceo/check-runs.ts';
import type { SignalSweep } from './ceo/signals.ts';
import type { ChatRelay } from './chat/relay.ts';
import type { Clock } from './clock.ts';
import type { CloudServices } from './cloud/service.ts';
import type { Config } from './config.ts';
import type { CopyAccess } from './copy-address/access.ts';
import type { CopyAddresses } from './copy-address/addresses.ts';
import type { CopyDialHub } from './copy-address/dial-hub.ts';
import type { Pool } from './db/pool.ts';
import type { CiSourceReadHub } from './delivery/ci-import.ts';
import type { CiLogHub } from './delivery/ci-log.ts';
import type { CommitProbeHub } from './delivery/commit-probe.ts';
import type { LogRing } from './diagnostics/log-ring.ts';
import type { Dispatcher } from './dispatcher/dispatcher.ts';
import type { Reaper } from './dispatcher/reaper.ts';
import type { Notifier } from './eventstore/notifier.ts';
import type { PgEventStore } from './eventstore/pg-event-store.ts';
import type { ExtensionHost } from './extension.ts';
import type { Mailer } from './mail/mailer.ts';
import type { RunnerOfflineHook } from './public-forms/offline-hook.ts';
import type { PushService } from './push/notifier.ts';
import type { RunnerGateway } from './runner-gateway/gateway.ts';
import type { RunnerRegistry } from './runner-gateway/registry.ts';
import type { Scheduler } from './scheduler/scheduler.ts';
import type { BoardService } from './sessions/board.ts';
import type { DiscoveryService } from './sessions/discovery.ts';
import type { SessionTurns } from './sessions/turns.ts';
import type { DirectUploads } from './storage-relay/direct.ts';
import type { StorageRelay } from './storage-relay/hub.ts';
import type { StorageReadRelay } from './storage-relay/read.ts';
import type { VideoDestinationClient } from './video/destinations.ts';
import type { YouTubeClient } from './video/youtube.ts';
import type { RelayHub } from './webhook-relay/hub.ts';

/** Everything a command, route or gateway needs. Built once in `createApp` (app.ts). */
export interface Ctx {
  config: Config;
  clock: Clock;
  pool: Pool;
  store: PgEventStore;
  notifier: Notifier;
  mailer: Mailer;
  /** Facebook and LinkedIn (a fake in tests; nothing else reaches those networks). */
  social: SocialClient;
  /** YouTube (a fake in tests; only the video worker uploads, the app validates a pasted refresh token). */
  youtube: YouTubeClient;
  /** Facebook Reels, Instagram Reels, X, LinkedIn, Bluesky and TikTok video posting (a fake in tests). */
  videoDestinations: VideoDestinationClient;
  /** Registered extensions (billing, support, ... in a hosted build; empty for a self-hosted server). */
  ext: ExtensionHost;
  log: FastifyBaseLogger;
  /** The server's recent log lines, for the CEO's full-power owner turn (`aom ceo diag server --kind logs`). */
  logRing?: LogRing;
  /** Late-bound long-lived services (assigned by createApp before any request is served). */
  services: Services;
}

/** The simulated workstation of simulation organizations (src/simulation). Absent when simulation hosting is off. */
export interface SimulationHost {
  /** Starts or stops the org's simulated workstation to match its simulation flag (fire and forget). */
  reconcile(orgId: string): void;
  /** Stops the org's simulated runner and deletes its files (the wipe). */
  dispose(orgId: string): Promise<void>;
  /** A local throwaway origin for a repository added in a simulation organization; resolves to its path. */
  createOrigin(orgId: string, name: string): Promise<string>;
  /** Resolves when the queued start or stop of the org's simulated workstation is done. */
  ready(orgId: string): Promise<void>;
  /** The state of the org's simulated runner process. */
  status(orgId: string): { state: 'running' | 'starting' | 'stopped' | 'unavailable'; detail: string };
}

export interface Services {
  simulation?: SimulationHost;
  runners: RunnerRegistry;
  gateway: RunnerGateway;
  dispatcher: Dispatcher;
  reaper: Reaper;
  scheduler: Scheduler;
  signals: SignalSweep;
  browser: BrowserGateway;
  chat: ChatRelay;
  /** Durable turns of discovery and boardroom sessions. */
  sessions: SessionTurns;
  /** The Discovery Studio orchestrator: the facilitated session state machine. */
  discovery: DiscoveryService;
  /** The Boardroom orchestrator: rounds, speaker choice, decision points, whiteboard and minutes. */
  board: BoardService;
  cloud: CloudServices;
  /** The inbound webhook relay: which runner serves which integration, and the requests waiting for an answer. */
  webhookRelay: RelayHub;
  /** Owner-only addresses of running copies (2.0 B7): where an address points, who may open it, the pipes to the computer. */
  copyAddresses: CopyAddresses;
  copyAccess: CopyAccess;
  copyDial: CopyDialHub;
  /** Live reads of a deploy repository's commits on the deploying workstation (memory only). */
  commitProbe: CommitProbeHub;
  /** Live reads of a repository's CI configuration files for an import of CI checks (memory only). */
  ciSourceRead: CiSourceReadHub;
  /** Live reads of one CI job's full masked log on the workstation that ran it (memory only). */
  ciLog: CiLogHub;
  /** The write relay to a firm's own storage: streams a file to the runner that holds the connection and keeps nothing. */
  storage: StorageRelay;
  /** The read relay from a firm's own storage: streams one stored file back through the server and keeps nothing. */
  storageRead: StorageReadRelay;
  /** The check runs (Card 69): unset until that service provides it, so a gap that needs a run is refused. */
  checkRuns?: CheckRunLookup | undefined;
  /** Direct browser-to-storage uploads: reported upload hosts and open grants (memory only). */
  direct: DirectUploads;
  /** What a public form does when the firm's runner is offline (the offline flow replaces the default). */
  publicFormsOffline?: RunnerOfflineHook;
  /** Runner-offline secure links: told when a runner reconnects (schedules a sweep after the settle delay). */
  formsOffline?: { onReconnect(workstationId: string): void };
  /** Web Push notifier (only when VAPID is configured). */
  push?: PushService;
}
