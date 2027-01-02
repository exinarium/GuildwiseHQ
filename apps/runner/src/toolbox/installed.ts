import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** What the runner installed or found: tool, version, where, which projects. Runner-owned, mode 600. */
export interface InstalledTool {
  id: string;
  label: string;
  version: string;
  /** Under the toolchains root. */
  path: string;
  /** `found`: already there (probe ok, registered or detected). */
  source: 'trusted' | 'approved' | 'found';
  /** Project ids, most recent first, at most 50. */
  projects: string[];
  installedAt: string;
  lastUsedAt: string;
}

export interface ToolRequestRecord {
  requestId: string;
  id: string;
  version: string;
  platform: string;
  projectId: string;
  orgId: string;
  cardId?: string;
  agentId?: string;
  shiftId?: string;
  onList: boolean;
  /** Screen words of the tool, when known (a failed install shows it in Settings > Tools). */
  label?: string;
  state: 'waiting' | 'approved' | 'declined' | 'installing' | 'installed' | 'failed';
  failure?: { code: 'download_failed' | 'checksum_failed' | 'not_allowed' | 'unsupported'; percent?: number };
  raisedAt: string;
  /**
   * The answer given on this computer (a local yes or no, the passkey, or a refusal relayed from the web), kept until it
   * was handed to the server (`queued`: the outbox then resends it until the server acknowledges it).
   */
  answer?: ToolRequestAnswer;
}

export interface ToolRequestAnswer {
  decision: 'approved' | 'refused';
  how: 'local' | 'passkey' | 'web';
  at: string;
  queued?: boolean;
}

interface Doc {
  tools: InstalledTool[];
  requests: ToolRequestRecord[];
}

const MAX_PROJECTS = 50;
const MAX_REQUESTS = 200;

/** One line of the report the server shows in Settings > Tools. */
export interface ReportedTool {
  toolId: string;
  label: string;
  version: string;
  source: 'trusted' | 'approved' | 'found';
  projectIds: string[];
  state: 'installed' | 'installing' | 'failed';
  failure?: { code: 'download_failed' | 'checksum_failed' | 'unsupported'; percent?: number };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InstalledStore {
  private doc: Doc = { tools: [], requests: [] };
  /** Called after every change that was written (the runner reports the list to the server). */
  onChange?: () => void;

  constructor(private readonly file: string) {
    if (existsSync(file)) {
      try {
        const j = JSON.parse(readFileSync(file, 'utf8')) as Partial<Doc>;
        this.doc = {
          tools: Array.isArray(j.tools) ? j.tools : [],
          requests: Array.isArray(j.requests) ? j.requests : [],
        };
      } catch {
        // an unreadable file starts empty; the next write replaces it
      }
    }
  }

  list(): InstalledTool[] {
    return this.doc.tools.map((t) => ({ ...t, projects: [...t.projects] }));
  }

  find(id: string, version: string): InstalledTool | undefined {
    return this.doc.tools.find((t) => t.id === id && t.version === version);
  }

  /** Records a tool for a project: a new record, or the existing one with the project added (reuse). */
  record(
    t: Omit<InstalledTool, 'projects' | 'installedAt' | 'lastUsedAt'>,
    projectId: string,
    now: string,
  ): InstalledTool {
    const have = this.find(t.id, t.version);
    if (have) {
      have.projects = [projectId, ...have.projects.filter((p) => p !== projectId)].slice(0, MAX_PROJECTS);
      have.lastUsedAt = now;
      this.save();
      return have;
    }
    const added: InstalledTool = { ...t, projects: [projectId], installedAt: now, lastUsedAt: now };
    this.doc.tools.push(added);
    this.save();
    return added;
  }

  /**
   * A project uses a tool that is already installed: the project is added to the existing record (the same version,
   * else the most recently used record of this tool). Nothing is written when there is no record or nothing changes.
   */
  noteUsed(id: string, version: string | undefined, projectId: string, now: string): boolean {
    const same = this.doc.tools.filter((t) => t.id === id);
    if (same.length === 0) return false;
    const have =
      (version ? same.find((t) => t.version === version || version.endsWith(t.version)) : undefined) ??
      [...same].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))[0];
    if (!have || have.projects[0] === projectId) return false;
    have.projects = [projectId, ...have.projects.filter((p) => p !== projectId)].slice(0, MAX_PROJECTS);
    have.lastUsedAt = now;
    this.save();
    return true;
  }

  /**
   * An install that failed without a Desk request of its own (a trusted install with no question): one failed record
   * per tool, version and project, replaced by the next failure and dropped by the next successful install.
   */
  noteFailed(
    r: Omit<ToolRequestRecord, 'state'> & { failure: NonNullable<ToolRequestRecord['failure']> },
  ): void {
    const have = this.doc.requests.find(
      (q) => q.id === r.id && q.version === r.version && q.projectId === r.projectId && q.state === 'failed',
    );
    if (have) {
      have.failure = r.failure;
      have.raisedAt = r.raisedAt;
      if (r.label) have.label = r.label;
      this.save();
      return;
    }
    this.addRequest({ ...r, state: 'failed' });
  }

  /** Drops the failed records of this tool and project (it is installed now). */
  clearFailed(id: string, projectId: string): void {
    const before = this.doc.requests.length;
    this.doc.requests = this.doc.requests.filter(
      (r) => !(r.id === id && r.projectId === projectId && r.state === 'failed'),
    );
    if (this.doc.requests.length !== before) this.save();
  }

  requests(): ToolRequestRecord[] {
    return this.doc.requests.map((r) => ({ ...r }));
  }

  request(requestId: string): ToolRequestRecord | undefined {
    return this.doc.requests.find((r) => r.requestId === requestId);
  }

  /** The open request for this tool and project, if one is waiting (no second Desk item). */
  waiting(id: string, version: string, projectId: string): ToolRequestRecord | undefined {
    return this.doc.requests.find(
      (r) => r.id === id && r.version === version && r.projectId === projectId && r.state === 'waiting',
    );
  }

  /** An approved request that has not been installed yet (of this version, when given). */
  approvedFor(id: string, projectId: string, version?: string): ToolRequestRecord | undefined {
    return this.doc.requests.find(
      (r) =>
        r.id === id &&
        r.projectId === projectId &&
        r.state === 'approved' &&
        (version === undefined || r.version === version),
    );
  }

  declinedFor(id: string, projectId: string, version?: string): ToolRequestRecord | undefined {
    return this.doc.requests.find(
      (r) =>
        r.id === id &&
        r.projectId === projectId &&
        r.state === 'declined' &&
        (version === undefined || r.version === version),
    );
  }

  /** Drops the declined requests of this tool and project, so the next check may ask again. Returns how many. */
  clearDeclined(id: string, projectId: string): number {
    const before = this.doc.requests.length;
    this.doc.requests = this.doc.requests.filter(
      (r) => !(r.id === id && r.projectId === projectId && r.state === 'declined'),
    );
    const n = before - this.doc.requests.length;
    if (n > 0) this.save();
    return n;
  }

  addRequest(r: ToolRequestRecord): void {
    this.doc.requests.push(r);
    if (this.doc.requests.length > MAX_REQUESTS)
      this.doc.requests.splice(0, this.doc.requests.length - MAX_REQUESTS);
    this.save();
  }

  setRequest(requestId: string, patch: Partial<Pick<ToolRequestRecord, 'state' | 'failure'>>): void {
    const r = this.request(requestId);
    if (!r) return;
    Object.assign(r, patch);
    if (patch.state && patch.state !== 'failed') delete r.failure;
    this.save();
  }

  /** Keeps the computer's answer to a request (a later call replaces it, e.g. `queued` once handed to the outbox). */
  setAnswer(requestId: string, answer: ToolRequestAnswer): void {
    const r = this.request(requestId);
    if (!r) return;
    r.answer = { ...answer };
    this.save();
  }

  /** The answers given on this computer that were not handed to the server yet. */
  pendingAnswers(): Array<{ requestId: string; answer: ToolRequestAnswer }> {
    return this.doc.requests
      .filter((r) => r.answer && !r.answer.queued)
      .map((r) => ({ requestId: r.requestId, answer: { ...(r.answer as ToolRequestAnswer) } }));
  }

  /** The installed tools plus the installs that are running or failed, as the server shows them (ids only, no paths). */
  report(max = 100): ReportedTool[] {
    const out: ReportedTool[] = this.doc.tools.map((t) => ({
      toolId: t.id,
      label: t.label,
      version: t.version,
      source: t.source,
      projectIds: t.projects.filter((p) => UUID.test(p)),
      state: 'installed',
    }));
    for (const r of this.doc.requests) {
      if (
        r.state !== 'installing' &&
        !(r.state === 'failed' && r.failure && r.failure.code !== 'not_allowed')
      )
        continue;
      if (!UUID.test(r.projectId)) continue;
      const have = out.find((t) => t.toolId === r.id && t.version === r.version && t.state !== 'installed');
      if (have) {
        if (!have.projectIds.includes(r.projectId)) have.projectIds.push(r.projectId);
        continue;
      }
      if (out.some((t) => t.toolId === r.id && t.version === r.version && t.state === 'installed')) continue;
      const code = r.failure?.code;
      out.push({
        toolId: r.id,
        label: r.label ?? this.doc.tools.find((t) => t.id === r.id)?.label ?? r.id,
        version: r.version,
        source: r.onList ? 'trusted' : 'approved',
        projectIds: [r.projectId],
        state: r.state === 'installing' ? 'installing' : 'failed',
        ...(r.state === 'failed' && code && code !== 'not_allowed'
          ? { failure: { code, ...(r.failure?.percent !== undefined ? { percent: r.failure.percent } : {}) } }
          : {}),
      });
    }
    return out.slice(0, max);
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.doc, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    try {
      this.onChange?.();
    } catch {
      // a report that cannot be sent never undoes a write
    }
  }
}
