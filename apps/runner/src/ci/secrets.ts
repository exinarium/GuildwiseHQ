import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CiJob } from '@aom/shared';
import { assertNotAgentSession, checkSeal, readPolicyKey, seal } from '../policy/integrity.ts';
import { writeFileAtomic } from '../policy/store.ts';
import { registerSecret } from '../secrets/redact.ts';
import type { CiJobSecrets } from './run-jobs.ts';

/**
 * Secrets for CI jobs. A server grant alone never releases a value: the value goes into a job only when the job declares
 * the secret, the Owner granted it on the server for that job, a local yes on this computer released it for exactly this
 * CI checks version (the definition sha256), and the value is stored here. The held kind is passkey-approvable.
 */
export const CI_SECRET_RELEASE_KIND = 'ci.secret_release';

export interface CiSecretRelease {
  projectId: string;
  path: string;
  job: string;
  secret: string;
  sha256: string;
}

const keyOf = (r: Pick<CiSecretRelease, 'projectId' | 'path' | 'job' | 'secret'>) =>
  `${r.projectId}\0${r.path}\0${r.job}\0${r.secret}`;

type Store = Record<string, { sha256: string }>;

export class CiSecretApprovals {
  constructor(readonly policyDir: string) {}

  private file(): string {
    return join(this.policyDir, 'ci-secret-approvals.json');
  }

  private read(): Store {
    try {
      const { check, body } = checkSeal(this.policyDir, JSON.parse(readFileSync(this.file(), 'utf8')));
      if (check !== 'ok') return {};
      return { ...((body as { approvals?: Store })?.approvals ?? {}) };
    } catch {
      return {};
    }
  }

  /** The definition hash a release was approved for (undefined: never approved here, or the seal is broken). */
  get(r: Pick<CiSecretRelease, 'projectId' | 'path' | 'job' | 'secret'>): string | undefined {
    return this.read()[keyOf(r)]?.sha256;
  }

  /** After the Desk click (a verified passkey) or a local yes: this secret, this job, exactly this definition. */
  approve(r: CiSecretRelease): void {
    assertNotAgentSession();
    const key = readPolicyKey(this.policyDir);
    if (!key) throw new Error('no policy key on this computer');
    const approvals = this.read();
    approvals[keyOf(r)] = { sha256: r.sha256 };
    writeFileAtomic(this.file(), `${JSON.stringify(seal(key, { approvals }))}\n`, 0o600);
  }
}

export interface CiSecretHold {
  kind: typeof CI_SECRET_RELEASE_KIND;
  summary: string;
  detail: string;
  commandHash: string;
  replay: { type: 'ci.secret'; body: CiSecretRelease };
}

export interface CiSecretsDeps {
  projectId: string;
  repoName: string;
  path: string;
  sha256: string;
  computer: string;
  grants: ReadonlyArray<{ job: string; secret: string }>;
  approvals: Pick<CiSecretApprovals, 'get'>;
  /** The workstation's stored values (deploySecrets.valuesFor). */
  valuesFor: (names: string[]) => Promise<Record<string, string>> | Record<string, string>;
  /** Raises the passkey-approvable hold for a granted secret not yet released here. */
  hold: (h: CiSecretHold) => void;
}

/** The secrets of one job: only granted, locally released and stored values; anything else is reported, never supplied. */
export async function ciJobSecrets(d: CiSecretsDeps, job: CiJob): Promise<CiJobSecrets> {
  const env: Record<string, string> = {};
  const report: CiJobSecrets['report'] = [];
  const blocked: string[] = [];
  const wanted: string[] = [];
  for (const secret of job.secrets) {
    if (!d.grants.some((g) => g.job === job.name && g.secret === secret)) {
      report.push({ name: secret, supplied: false, reason: 'not granted' });
      continue;
    }
    const release = { projectId: d.projectId, path: d.path, job: job.name, secret, sha256: d.sha256 };
    if (d.approvals.get(release) !== d.sha256) {
      d.hold({
        kind: CI_SECRET_RELEASE_KIND,
        summary:
          `give ${secret} to CI job "${job.name}" of ${d.repoName} (exactly this CI checks version)`.slice(
            0,
            300,
          ),
        detail: `CI checks ${d.path} of ${d.repoName}\n  sha256 ${d.sha256}\n  job ${job.name}\n  secret ${secret}\n\nApproving gives this stored secret to this one job of exactly this CI checks version, masked in its logs. Any change to the CI checks asks again.`,
        commandHash: d.sha256,
        replay: { type: 'ci.secret', body: release },
      });
      report.push({ name: secret, supplied: false, reason: `waiting for your yes on ${d.computer}` });
      blocked.push(`waiting for your yes on ${d.computer} to give ${secret} to this job (Desk, passkey)`);
      continue;
    }
    wanted.push(secret);
  }
  const values = wanted.length ? await d.valuesFor(wanted) : {};
  for (const secret of wanted) {
    const v = values[secret];
    if (!v) {
      report.push({ name: secret, supplied: false, reason: `not stored on ${d.computer}` });
      blocked.push(`${secret} is not stored on ${d.computer}`);
      continue;
    }
    registerSecret(v);
    env[secret] = v;
    report.push({ name: secret, supplied: true });
  }
  return { env, report, ...(blocked.length ? { blocked: blocked.join('; ').slice(0, 500) } : {}) };
}
