import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { e2eDatabaseName, freeLoopbackPortSync } from '../../apps/server/test/helpers/run-database.ts';

export const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
/** The runner's id of this run (handoff runs); a stack of its own is derived from it. */
const RUN_ID = /^[a-z0-9]{1,40}$/.test(process.env.AOM_TEST_RUN_ID ?? '')
  ? process.env.AOM_TEST_RUN_ID
  : undefined;
export const E2E_DIR = process.env.AOM_E2E_DIR ?? (RUN_ID ? `/tmp/aom-e2e-${RUN_ID}` : '/tmp/aom-e2e');
// Port: AOM_E2E_PORT wins; else a free port picked once by the first process that loads this file (the Playwright main
// process). AOM_E2E_RUN_PORT hands it to the workers, the server and every child; it is internal, never set it by hand.
export const PORT_PINNED = !!process.env.AOM_E2E_PORT;
if (!PORT_PINNED && !process.env.AOM_E2E_RUN_PORT)
  process.env.AOM_E2E_RUN_PORT = String(freeLoopbackPortSync());
export const PORT = Number(process.env.AOM_E2E_PORT || process.env.AOM_E2E_RUN_PORT);
export const BASE_URL = `http://localhost:${PORT}`;
// Database: AOM_E2E_DB wins (dropped and created at setup, never dropped at teardown); else the run's own.
export const DB_PINNED = !!process.env.AOM_E2E_DB;
const derived = e2eDatabaseName({ runId: RUN_ID, root: ROOT });
export const DB_NAME = process.env.AOM_E2E_DB || derived.name;
export const DB_SOURCE = DB_PINNED ? 'AOM_E2E_DB' : derived.source;
// the Postgres of the stack: the dev container by default; a private stack names its own (AOM_E2E_PG_HOSTPORT=127.0.0.1:55433)
const PG_HOSTPORT = process.env.AOM_E2E_PG_HOSTPORT ?? '127.0.0.1:5433';
export const PG_ADMIN_URL = `postgres://aom:aom@${PG_HOSTPORT}/postgres`;
export const DATABASE_URL = `postgres://aom:aom@${PG_HOSTPORT}/${DB_NAME}`;
export const MAILPIT_API = process.env.AOM_MAILPIT_API ?? 'http://127.0.0.1:8025';
export const SMTP_URL = process.env.AOM_E2E_SMTP_URL ?? 'smtp://127.0.0.1:1025';
// Mail tag: AOM_E2E_MAIL_TAG wins (pin it to reuse a run's accounts and mail); else picked once by the first process that
// loads this file (the Playwright main process). AOM_E2E_RUN_MAIL_TAG hands it to the workers and every child; it is
// internal, never set it by hand. A fresh tag per run means a run never sees mail of an earlier or a concurrent run.
if (!process.env.AOM_E2E_MAIL_TAG && !process.env.AOM_E2E_RUN_MAIL_TAG)
  process.env.AOM_E2E_RUN_MAIL_TAG = `r${randomBytes(4).toString('hex')}`;
export const MAIL_TAG = (
  process.env.AOM_E2E_MAIL_TAG ||
  process.env.AOM_E2E_RUN_MAIL_TAG ||
  ''
).toLowerCase();
if (!/^[a-z0-9]{1,24}$/.test(MAIL_TAG))
  throw new Error(`AOM_E2E_MAIL_TAG must be 1-24 of [a-z0-9] (got "${MAIL_TAG}")`);

/** This run's own address for `local`: `local+<tag>@domain`. Mail to it can only be this run's (see support/mail.ts). */
export const runEmail = (local: string, domain = 'e2e.test'): string =>
  `${local.toLowerCase()}+${MAIL_TAG}@${domain.toLowerCase()}`;

/** Port of the local TLS proxy in front of the hosted build. The harness listens on it, so it must not be a declared test service. */
export const TLS_PORT = Number(process.env.AOM_E2E_TLS_PORT ?? 4711);
export const HOSTED_URL = process.env.AOM_E2E_HOSTED_URL ?? 'http://localhost:4710';
/** Host ports of the deploy-setup-journey containers: registry, ssh, http, shop. Docker publishes them (DevOps runs them). */
const [REG_P = 4720, SSH_P = 4721, HTTP_P = 4722, SHOP_P = 4723] = (
  process.env.AOM_E2E_JOURNEY_PORTS ?? '4720,4721,4722,4723'
)
  .split(',')
  .map(Number);
export const JOURNEY_PORTS = { registry: REG_P, ssh: SSH_P, http: HTTP_P, shop: SHOP_P };
/** Results (json report, traces) live outside E2E_DIR, which the global setup deletes. */
export const RESULTS_DIR = process.env.AOM_E2E_RESULTS ?? `${E2E_DIR}-results`;

export const ADMIN = { email: 'admin@e2e.test', name: 'E2E Admin', password: 'admin-password-12345' };
export const MEMBER = { email: runEmail('member'), name: 'E2E Member', password: 'member-password-12345' };
/** The platform administrator (created by the global setup; sets up two-factor login at first sign-in). */
export const SUPER = {
  email: 'platform@e2e.test',
  name: 'E2E Platform',
  password: 'platform-password-12345',
};
/** Owner of an organization started from a platform invitation. */
export const NEWORG = {
  email: runEmail('neworg'),
  name: 'E2E NewOrg',
  password: 'neworg-password-12345',
  org: 'Newco',
};
/** Owner of an organization started in Business mode from a platform invitation (platform spec). */
export const BIZORG = {
  email: runEmail('bizorg'),
  name: 'E2E BizOrg',
  password: 'bizorg-password-12345',
  org: 'Bizco',
};
/** Owner of a dev organization switched to Business mode and back (business-mode spec). */
export const MODESW = { email: 'modesw@e2e.test', name: 'E2E ModeSwitch', password: 'modesw-password-12345' };
/** Owner of a dev organization that switches to Business mode and runs the business card types (business-card-types spec). */
export const BIZCARDS = {
  email: 'bizcards@e2e.test',
  name: 'E2E BizCards',
  password: 'bizcards-password-12345',
};
/** A Member invited to the admin's organization by the Owner (org-members spec). */
export const ORGMEM = { email: runEmail('orgmem'), name: 'E2E OrgMem', password: 'orgmem-password-12345' };
export const OTHER = { email: 'other@e2e.test', name: 'E2E Other', password: 'other-password-12345' };
/** Review settings spec: a manager of its own project (kept apart from OTHER, which core-loop creates fresh). */
export const REVMGR = { email: 'revmgr@e2e.test', name: 'E2E RevMgr', password: 'revmgr-password-12345' };

/** M3 specs: one user for the DevOps/vault flows, an owner and a guest for project sharing. */
export const DEVOPS = { email: 'devops@e2e.test', name: 'E2E DevOps', password: 'devops-password-12345' };
export const SHARER = { email: 'sharer@e2e.test', name: 'E2E Sharer', password: 'sharer-password-12345' };
export const GUEST = { email: 'guest@e2e.test', name: 'E2E Guest', password: 'guest-password-12345' };
/** A guest of the pull-request specs (pr-only, pr-review-daily-cap), apart from GUEST which sharing creates. */
export const PRGUEST = {
  email: 'prguest@e2e.test',
  name: 'E2E PR Guest',
  password: 'prguest-password-12345',
};

/** Interests migration spec: an owner whose database holds a feed project, as before org-level interests. */
export const MIGRANT = { email: 'migrant@e2e.test', name: 'E2E Migrant', password: 'migrant-password-12345' };

/** Ranking spec: an Owner whose organization has projects to order, a personal vault to merge, and a Member who may only look. */
export const RANKER = { email: 'ranker@e2e.test', name: 'E2E Ranker', password: 'ranker-password-12345' };
export const RANKMEM = {
  email: runEmail('rankmem'),
  name: 'E2E RankMem',
  password: 'rankmem-password-12345',
};

/** M6 research spec. */
export const SCHOLAR = { email: 'scholar@e2e.test', name: 'E2E Scholar', password: 'scholar-password-12345' };

export const paths = {
  server: join(ROOT, 'apps/server/dist/main.mjs'),
  runnerBin: join(ROOT, 'apps/runner/dist/aom-runner.mjs'),
  webDist: join(ROOT, 'apps/web/dist'),
  origin: join(E2E_DIR, 'origin/toy.git'),
  repoRoot: join(E2E_DIR, 'repos'),
  toyClone: join(E2E_DIR, 'repos/toy'),
  runnerData: join(E2E_DIR, 'runner'),
  /** Data dir of an extra runner (M3 specs). */
  runnerHome: (name: string) => join(E2E_DIR, `runner-${name}`),
  /** Temp dir for git vault fixtures (bare origin + clones); never pushed anywhere real. */
  vaults: join(E2E_DIR, 'vaults'),
  pids: join(E2E_DIR, 'pids.json'),
  serverLog: join(E2E_DIR, 'server.log'),
  runnerLog: join(E2E_DIR, 'runner.out.log'),
};

/** M4: the user of the tester / bug loop specs (own runner, own project TST). */
export const TESTER = { email: 'tester@e2e.test', name: 'E2E Tester', password: 'tester-password-12345' };

/** M7 intake spec: own user, own runner (mock), projects INT and OTH on the toy repo, a BA and two builders. */
export const INTAKER = { email: 'intaker@e2e.test', name: 'E2E Intaker', password: 'intaker-password-12345' };
/** Discovery Studio spec: own user, own runner (mock), project DSC on the toy repo, an analyst, a BA and a CEO. */
export const DISCOVERER = {
  email: 'discoverer@e2e.test',
  name: 'E2E Discoverer',
  password: 'discoverer-password-12345',
};
/** Boardroom spec: own user, own runner (mock). */
export const BOARDER = {
  email: 'boarder@e2e.test',
  name: 'E2E Boarder',
  password: 'boarder-password-12345',
};
/** M9 HR board spec: the owner of the HR project and an additional manager of it. */
export const HR = { email: 'hr@e2e.test', name: 'E2E HR', password: 'hr-password-12345' };
export const HRGUEST = {
  email: 'hrguest@e2e.test',
  name: 'E2E HR Guest',
  password: 'hrguest-password-12345',
};

/** M8 outbox spec: own user, own runner (mock, fake gh, fake Jira), project OUT on the toy repo, a BA, a builder, a reviewer. */
export const OUTBOXER = {
  email: 'outboxer@e2e.test',
  name: 'E2E Outboxer',
  password: 'outboxer-password-12345',
};

/** M10 organization designer spec: the owner of the organization and an additional manager of its project. */
export const DESIGNER = {
  email: 'designer@e2e.test',
  name: 'E2E Designer',
  password: 'designer-password-12345',
};
export const DESIGNGUEST = {
  email: 'designguest@e2e.test',
  name: 'E2E Design Guest',
  password: 'designguest-password-12345',
};

/** Sandbox spec: own user and a mock runner that reports `unsandboxed` (AOM_RUNNER_MOCK_SANDBOX, test only). */
export const SANDBOXER = {
  email: 'sandboxer@e2e.test',
  name: 'E2E Sandboxer',
  password: 'sandboxer-password-12345',
};

/** Workability spec: own user, own runner (mock), project WRK on the toy repo, a builder and ONE senior reviewer. */
export const WORKER = { email: 'worker@e2e.test', name: 'E2E Worker', password: 'worker-password-12345' };
/** Small-crew notice spec: own user, own runner (mock), project SMC on the toy repo, a builder and a reviewer, no architect. */
export const SMALLCREW = {
  email: 'smallcrew@e2e.test',
  name: 'E2E SmallCrew',
  password: 'smallcrew-password-12345',
};
/** Dependency-kind spec: own user, own runner (mock), project DEP on the toy repo, a builder, a reviewer and a tester. */
export const DEPENDER = {
  email: 'depender@e2e.test',
  name: 'E2E Depender',
  password: 'depender-password-12345',
};

/** Phases spec: own user, own runner (mock), project PHS on the toy repo, a BA, a builder, a reviewer and a tester. */
/** Run-steps spec: an owner who sets up how to start the project and scans it with the mock DevOps engineer. */
export const STEPPER = { email: 'stepper@e2e.test', name: 'E2E Stepper', password: 'stepper-password-12345' };
/** CI import spec: an owner who imports CI checks from the GitHub Actions workflows of two repositories of their own. */
export const CIIMPORTER = {
  email: 'ciimporter@e2e.test',
  name: 'E2E CiImporter',
  password: 'ciimporter-password-12345',
};
/** CI gate spec: an owner of a two-repository project (a hosting repository with a core submodule) and a scripted CI workstation. */
export const CIGATE = { email: 'cigate@e2e.test', name: 'E2E CiGate', password: 'cigate-password-12345' };
/** CI full-log spec: an owner with one repository, approved CI checks and a scripted CI workstation that keeps job logs. */
export const CIFULL = { email: 'cifull@e2e.test', name: 'E2E CiFull', password: 'cifull-password-12345' };
/** Deploy-setup spec (v1b): an owner who adopts a throwaway Docker Compose stack through the guided wizard. */
export const DEPLOYER = {
  email: 'deployer@e2e.test',
  name: 'E2E Deployer',
  password: 'deployer-password-12345',
};
/** Deploy-setup journey spec: an owner who sets up deploys for a stack on their own server (a throwaway sshd container). */
export const JOURNEYER = {
  email: 'journeyer@e2e.test',
  name: 'E2E Journeyer',
  password: 'journeyer-password-12345',
};
export const PHASER = { email: 'phaser@e2e.test', name: 'E2E Phaser', password: 'phaser-password-12345' };

/** BA reporter spec (docs/design/phases.md Part B): own user, own runner (mock), project RPT, a BA and a builder. */
export const REPORTER = {
  email: 'reporter@e2e.test',
  name: 'E2E Reporter',
  password: 'reporter-password-12345',
};

/** Repository hygiene spec (docs/design/phases.md addendum): own user, own runner (mock), project HYG on its own repo `notes-app`. */
export const HYGIENER = {
  email: 'hygiener@e2e.test',
  name: 'E2E Hygiener',
  password: 'hygiener-password-12345',
};

/** Interests spec (docs/design/interests.md): own user, own runner (mock), a personal vault, feed and research projects. */
export const INTERESTER = {
  email: 'interester@e2e.test',
  name: 'E2E Interester',
  password: 'interester-password-12345',
};

/** Polish spec: own user and runner (mock) for the command palette, shortcuts, priority, pictures, chats and Unpair. */
export const POLISHER = {
  email: 'polisher@e2e.test',
  name: 'E2E Polisher',
  password: 'polisher-password-12345',
};

/** Schedules spec (docs/design/restructure.md Part B): an owner with a runner, and a guest on one shared project. */
export const SCHEDULER = {
  email: runEmail('scheduler'),
  name: 'E2E Scheduler',
  password: 'scheduler-password-12345',
};
export const SCHEDGUEST = {
  email: 'schedguest@e2e.test',
  name: 'E2E SchedGuest',
  password: 'schedguest-password-12345',
};

/** Agent projects spec (docs/design/restructure.md Part A): own user and a paired (offline) workstation; allow-lists, focus and the cap. */
export const ALLOWER = {
  email: 'allower@e2e.test',
  name: 'E2E Allower',
  password: 'allower-password-12345',
};

/** Project convert spec (docs/design/restructure.md Part C): an owner with a runner, and a guest on one shared research project. */
export const CONVERTER = {
  email: 'converter@e2e.test',
  name: 'E2E Converter',
  password: 'converter-password-12345',
};
export const CONVGUEST = {
  email: 'convguest@e2e.test',
  name: 'E2E ConvGuest',
  password: 'convguest-password-12345',
};

/** Budgets spec (cost tracking, per-project budgets): an owner with a mock runner on the toy repo. */
export const BUDGETEER = {
  email: 'budgeteer@e2e.test',
  name: 'E2E Budgeteer',
  password: 'budgeteer-password-12345',
};

/** "Add a workstation" wizard spec. */
export const INSTALLER = {
  email: 'installer@e2e.test',
  name: 'E2E Installer',
  password: 'installer-password-12345',
};

/** Contact us spec: a member who writes in, and a second platform account that answers in the Support inbox. */
export const SUPPORTER = {
  email: 'supporter@e2e.test',
  name: 'E2E Supporter',
  password: 'supporter-password-12345',
};
/** Tour spec: an organization Owner whose first-login tour the spec switches on. */
export const TOURIST = {
  email: 'tourist@e2e.test',
  name: 'E2E Tourist',
  password: 'tourist-password-12345',
};
export const SUPPORT_ADMIN = {
  email: 'support-admin@e2e.test',
  name: 'E2E Support Admin',
  password: 'support-admin-password-12345',
};

/** Architect spec: own user, own runner (mock), project ARC on the toy repo, the organization vault, a full team with an architect. */
export const ARCHITECT = {
  email: 'architect@e2e.test',
  name: 'E2E Architect',
  password: 'architect-password-12345',
};

/** Requirement gap spec: own user, own runner (mock), project RQG on the toy repo, a builder and a reviewer. */
export const GAPPER = {
  email: 'gapper@e2e.test',
  name: 'E2E Gapper',
  password: 'gapper-password-12345',
};

/** Mobile spec: an organization Owner on a phone (bottom tab bar, the More menu). */
export const MOBILER = {
  email: 'mobiler@e2e.test',
  name: 'E2E Mobiler',
  password: 'mobiler-password-12345',
};

/** Where a spec writes a debugging screenshot: the results folder (writable in a tester shift), not a fixed /tmp path. */
export function shotPath(name: string): string {
  mkdirSync(join(RESULTS_DIR, 'screenshots'), { recursive: true });
  return join(RESULTS_DIR, 'screenshots', name);
}

/** True inside an agent session (a tester shift): the runner then refuses every local approval write. */
export const IN_AGENT_SESSION = !!(process.env.AOM_SHIFT_TOKEN || process.env.AOM_SHIFT_ID);

/**
 * Why a spec that needs a local approval on its own test runner cannot run inside a tester shift: the runner never writes its
 * local approval settings from an agent session (apps/runner/src/policy/integrity.ts). Shared by the config and the spec.
 */
export const LOCAL_APPROVAL_REASON =
  'needs a local approval on its own test runner, which the runner refuses from an agent session ' +
  '("the local approval settings are never written from an agent session"): run outside the sandbox by DevOps';

/** Crews spec: own user, a paired mock runner whose reported runtimes get a Claude account (3 or unsized seats), project CRW. */
export const CREWER = {
  email: 'crewer@e2e.test',
  name: 'E2E Crewer',
  password: 'crewer-password-12345',
};

/** Team spec: own user, a paired mock runner and project TMS. */
export const TEAMER = {
  email: 'teamer@e2e.test',
  name: 'E2E Teamer',
  password: 'teamer-password-12345',
};

/** Office work only spec (GWP-244): an owner whose only computer is a Windows PC without the Linux feature. */
export const OFFICER = {
  email: 'officer@e2e.test',
  name: 'E2E Officer',
  password: 'officer-password-12345',
};

/** Project plan spec (2.0 B4): own user, a paired mock runner and an organization with its built-in CEO (Ada). */
export const PLANNER = {
  email: 'planner@e2e.test',
  name: 'E2E Planner',
  password: 'planner-password-12345',
};
/** Recipe-script spec: an owner whose vault delivery/ holds a recipe written by hand (no setup.json). */
export const RECIPER = {
  email: 'reciper@e2e.test',
  name: 'E2E Reciper',
  password: 'reciper-password-12345',
};

/** Document filing spec: own user, own runner (mock), project DOC on the toy repo, the organization vault, a team with an architect. */
export const DOCFILER = {
  email: 'docfiler@e2e.test',
  name: 'E2E Doc Filer',
  password: 'docfiler-password-12345',
};

/** Dependency-decision spec: own user, own runner (mock), project DDC on the toy repo, a builder, a reviewer and a tester. */
export const DECIDER = {
  email: 'decider@e2e.test',
  name: 'E2E Decider',
  password: 'decider-password-12345',
};

/** Build-ahead rebuild spec: own user, own runner (mock), project BAR on the toy repo, a builder, a reviewer and a tester. */
export const REBUILDER = {
  email: 'rebuilder@e2e.test',
  name: 'E2E Rebuilder',
  password: 'rebuilder-password-12345',
};
