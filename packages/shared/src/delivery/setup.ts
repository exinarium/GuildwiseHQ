import { z } from 'zod';
import { RunHealthSchema } from '../runs/plan.ts';
import { EnvNameSchema, GateSchema } from './gate.ts';
import { OwnScriptArgSchema, Sha256HexSchema, VaultScriptPathSchema } from './own-script.ts';
import { ReleasedBySchema, SECRET_NAME, TriggerSchema } from './recipe.ts';

/**
 * The guided deploy setup (docs/design/deploy-run-ux-design.md sections 4.2 and 4.3). `delivery/setup.json` holds what the
 * person answered and what was adopted from the probe; a pure compiler (`compileSetup`, setup-compile.ts) turns it into
 * `recipe.yaml` and one script per environment. All of them are in the bundle the Owner approves, so the approval hash, the
 * drift check and `deploy.exec` do not change. Every user-supplied value is validated here to a strict character set; the
 * compiler single-quotes it on top (two layers: a value that passes here still never reaches a shell unquoted).
 */

export const SETUP_FILE = 'setup.json';
export const SETUP_VERSION = 1;
/** The compiler version recorded in `setup.json`: a newer compiler never silently rewrites approved scripts. */
export const SETUP_GENERATOR = 'setup-1.4';
/** Did an older compiler write these scripts? (The "improved steps are available" nudge.) */
export const isOlderGenerator = (g: string): boolean => g !== SETUP_GENERATOR;

/** `/abs/path` or `~/path`: letters, digits and `._/+@=-` only, no `..`. */
const PATH_RE = /^(?:~\/|\/)[A-Za-z0-9._/+@=-]*$/;
const noDotDot = (p: string) => !p.split('/').includes('..');
export const LocalPathSchema = z
  .string()
  .min(1)
  .max(300)
  .regex(PATH_RE, 'a full path like /home/you/app or ~/app (letters, digits and . _ / + @ = - only)')
  .refine(noDotDot, 'a path cannot contain ..');
export const RemotePathSchema = z
  .string()
  .min(2)
  .max(300)
  .regex(
    /^\/[A-Za-z0-9._/+@=-]*$/,
    'a full path on the server like /opt/app (letters, digits and . _ / + @ = - only)',
  )
  .refine(noDotDot, 'a path cannot contain ..');
/** The settings file kept on the computer for a script: a plain path, never a place where credentials live. */
export const SetupEnvFileSchema = LocalPathSchema.refine(
  (p) =>
    !/(^|\/)(\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config\/gcloud|etc|proc|sys|root)(\/|$)/.test(p) &&
    !/(^|\/)id_[a-z0-9]+/i.test(p),
  'a settings file of your own (not an ssh, cloud or system folder)',
);
export const ServiceNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, 'a service name has letters, digits and . _ - only');
export const ImageNameSchema = z
  .string()
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._/-]*$/, 'an image name has lowercase letters, digits and . _ / - only');
export const EnvVarNameSchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]{0,62}$/, 'a variable name is UPPER_SNAKE_CASE');
export const SshAliasSchema = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'a server name has letters, digits and . _ - only');
export const ComposeProjectSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'a compose project name has lowercase letters, digits, - and _ only');
/** A registry host with an optional port: `registry.example.com`, `192.168.1.11:5000`. */
export const RegistryHostSchema = z
  .string()
  .max(120)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?$/,
    'a registry address like registry.example.com or 192.168.1.5:5000',
  );
export const SetupUrlSchema = z
  .string()
  .max(500)
  .regex(/^https?:\/\/[A-Za-z0-9._~:/?#@%&=+,${}-]+$/, 'an address like https://app.example.com/ready');

/** The health address of a guided environment: a web address, or `${appUrl}` followed by a path. */
export const HealthUrlSchema = z
  .string()
  .max(500)
  .regex(
    /^(?:https?:\/\/|\$\{appUrl\})[A-Za-z0-9._~:/?#@%&=+,-]*$/,
    'an address like https://app.example.com/ready',
  );

// ------------------------------------------------------------------------------ apps that run without Docker

/** Unit types that are not an app (restarting them can take other things down) and the machine's own services. */
const UNIT_TYPE_DENIED = /\.(target|slice|socket|mount|device)$/i;
const UNIT_NAME_DENIED = /^(docker|containerd|sshd?|systemd-.*)(\.service)?$/i;
export const UnitNameSchema = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9:_.@-]*$/, 'a service name like myapp or myapp.service')
  .refine(
    (u) => !UNIT_TYPE_DENIED.test(u),
    'only a service can be restarted (not a target, slice, socket, mount or device)',
  )
  .refine(
    (u) => !UNIT_NAME_DENIED.test(u),
    'this is a service of the machine itself (docker, containerd, ssh or systemd); Guildwise never restarts it',
  );
export const ProcessNameSchema = z
  .string()
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'a process name has letters, digits and . _ - only')
  .refine((n) => !/^all$/i.test(n), 'the name "all" would restart every pm2 process; name the app itself')
  .refine((n) => !/^\d+$/.test(n), 'a pm2 name cannot be only digits (pm2 reads that as a process number)');

/** The program of a command is never an option: `-x` would be read as a flag by the tools that start it. */
const ProgramArgv = (max: number, maxItems: number, min = 1) =>
  z
    .array(z.string().max(max))
    .min(min)
    .max(maxItems)
    .refine(
      (a) => !(a[0] ?? '').startsWith('-'),
      'the first word must be a program, not an option (it cannot start with -)',
    );

/** How the running app is restarted. Detected, then confirmed by the person; `sudo` only with their explicit yes. */
export const DirectManagerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('systemd'),
    unit: UnitNameSchema,
    /** `user`: `systemctl --user` (no sudo needed); `system`: `systemctl` (sudo only when `sudo` is true). */
    scope: z.enum(['system', 'user']).default('system'),
    sudo: z.boolean().default(false),
  }),
  z.object({ kind: z.literal('pm2'), name: ProcessNameSchema }),
  /** A restart command of the person's own (argv, no shell). */
  z.object({
    kind: z.literal('command'),
    restart: ProgramArgv(300, 20),
    sudo: z.boolean().default(false),
  }),
]);
export type DirectManager = z.infer<typeof DirectManagerSchema>;

export const DirectBuildStepSchema = z.object({
  label: z.string().min(1).max(120),
  /** Run in the new release folder (argv, no shell). */
  argv: ProgramArgv(300, 30),
});

/**
 * An app that runs directly on a machine (no Docker): `<appDir>/releases/<12 characters of the commit>` folders, `<appDir>/current`
 * is a symlink to the one that runs. `shared` names files and folders that live in `<appDir>/shared` and are linked into every
 * release (settings file, uploads). The folder `appDir` must already exist and belong to the signed-in user.
 */
export const DirectAppSchema = z.object({
  appDir: LocalPathSchema,
  /**
   * Where the symlink to the running release lives (default `<appDir>/current`). The service must start from this path. For an app
   * that runs from a plain folder today, set it to that folder and `adoptFolder` to true: the first deploy moves that folder to
   * `<appDir>/releases/initial` and puts the link in its place (same disk, one `mv`); nothing is deleted.
   */
  currentLink: LocalPathSchema.optional(),
  /** The person confirmed that `currentLink` may be a plain folder that is turned into the first release (see above). */
  adoptFolder: z.boolean().optional(),
  /** How many release folders to keep (the running one and the previous one are never removed). */
  keep: z.number().int().min(2).max(30).default(5),
  /** Install/build commands run in the new release folder, in order (taken from "Your app" start steps when possible). */
  build: z.array(DirectBuildStepSchema).max(10).default([]),
  manager: DirectManagerSchema,
  shared: z
    .array(
      z
        .string()
        .regex(/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,100}$/)
        .refine(noDotDot, 'no ..'),
    )
    .max(20)
    .default([]),
});
export type DirectApp = z.infer<typeof DirectAppSchema>;

// ------------------------------------------------------------------------------ build settings of a compose service

/** A Docker build argument name (a shell and Dockerfile identifier). */
export const BuildArgNameSchema = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
    'a build argument name has letters, digits and _ and does not start with a digit',
  );

/**
 * A build argument: plain text, or the NAME of a deploy secret that the deploying computer resolves when the deploy runs. A
 * secret is only ever stored as its name: the value never enters setup.json, the scripts or the preview.
 */
export const BuildArgSchema = z.union([
  z
    .object({
      name: BuildArgNameSchema,
      value: z
        .string()
        .max(1000)
        .refine((v) => !/[\0\r\n]/.test(v), 'a build argument is one line'),
    })
    .strict(),
  z
    .object({
      name: BuildArgNameSchema,
      secret: z.string().regex(SECRET_NAME, 'a secret name is UPPER_SNAKE_CASE'),
    })
    .strict(),
]);
export type BuildArg = z.infer<typeof BuildArgSchema>;
export const isSecretArg = (a: BuildArg): a is Extract<BuildArg, { secret: string }> => 'secret' in a;

export const BuildTargetSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/,
    'a build target is the name of a Dockerfile stage (letters, digits, . _ -)',
  );

/** A BuildKit secret id (the `id=` of `RUN --mount=type=secret`, and the key under compose `secrets:`). */
export const BuildSecretIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
    'a secret mount name has letters, digits and . _ - and starts with a letter or digit',
  );

/**
 * A BuildKit secret mount: the value of a deploy secret, given to the build as a secret (`RUN --mount=type=secret,id=<id>`),
 * never as a build argument, so it is not kept in the image or its history. Only the secret's NAME is stored.
 */
export const BuildMountSchema = z
  .object({
    id: BuildSecretIdSchema,
    secret: z.string().regex(SECRET_NAME, 'a secret name is UPPER_SNAKE_CASE'),
  })
  .strict();
export type BuildMount = z.infer<typeof BuildMountSchema>;

/** Build settings of one service. Every key is optional with no default, and a list is never empty. */
export const ServiceBuildSchema = z
  .object({
    args: z.array(BuildArgSchema).min(1).max(30).optional(),
    target: BuildTargetSchema.optional(),
    /** Secret mounts (`RUN --mount=type=secret,id=<id>`). Absent: none. */
    mounts: z.array(BuildMountSchema).min(1).max(20).optional(),
  })
  .strict();
export type ServiceBuild = z.infer<typeof ServiceBuildSchema>;

/** Another service of the same compose file that is rebuilt from the approved version and restarted with the app. */
export const AlsoRebuildSchema = z
  .object({
    service: ServiceNameSchema,
    /** Its own image name, so its versions and rollback are separate. */
    imageName: ImageNameSchema,
    build: ServiceBuildSchema.optional(),
    /**
     * On a server: the `.env` key that pins this service's image (`WORKER_IMAGE`). Absent: it is named in
     * docker-compose.guildwise.yml. The name is checked in validateBuildShape, so the message names the service.
     */
    imageVar: z.string().max(64).optional(),
  })
  .strict();
export type AlsoRebuild = z.infer<typeof AlsoRebuildSchema>;

export const SetupAppSchema = z.object({
  /** The compose file of the app: local (`~/...` allowed) or an absolute path on the server. */
  composeFile: LocalPathSchema,
  /** Compose project name (`-p`); absent: the name inside the compose file. */
  composeProject: ComposeProjectSchema.optional(),
  /** The only service that is rebuilt or restarted. */
  service: ServiceNameSchema,
  imageName: ImageNameSchema,
  /**
   * On a server: the `.env` key that pins the image (`GUILDWISE_IMAGE`). Absent: the new version is named in an override file
   * (`docker-compose.guildwise.yml`) next to the compose file, so neither the compose file nor `.env` needs a variable.
   */
  imageVar: EnvVarNameSchema.optional(),
  /** "Pull the new version from a registry": the registry address; the image is `<registry>/<imageName>:<commit>`. */
  registry: RegistryHostSchema.optional(),
  /** "Build on the server": where the approved version's files are put on the server (default next to the compose file). */
  sourceDir: RemotePathSchema.optional(),
  /**
   * How many `<imageName>:<commit>` tags to keep on this computer (older ones are removed, never the running or previous).
   * Only used when the app runs on this computer: a server's images are not pruned.
   */
  imageKeep: z.number().int().min(1).max(50).default(5),
  appUrl: SetupUrlSchema.optional(),
  /** Build settings of the app service. Absent: built as before (the approved version as the context, nothing else). */
  build: ServiceBuildSchema.optional(),
  /** Other services of the same compose file that are rebuilt from the approved version and restarted with the app. */
  alsoRebuild: z.array(AlsoRebuildSchema).min(1).max(8).optional(),
});
export type SetupApp = z.infer<typeof SetupAppSchema>;

/** Does any rebuilt service of this app pin its image in the server's `.env`? */
export const anyImageVar = (a: Pick<SetupApp, 'imageVar' | 'alsoRebuild'>): boolean =>
  !!a.imageVar || (a.alsoRebuild ?? []).some((x) => !!x.imageVar);

const Keep = z.number().int().min(0).max(500).default(20);

/** A folder inside the checkout: relative, no '.' or '..' segment, not inside .git. */
export const CheckoutSubdirSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(
    /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/,
    'a folder inside the approved version, like runner-release/ (no leading /)',
  )
  .refine(
    (p) =>
      !p
        .replace(/\/$/, '')
        .split('/')
        .some((s) => s === '.' || s === '..'),
    "the folder must stay inside the approved version (no '.' or '..')",
  )
  .refine((p) => p.split('/')[0] !== '.git', 'the folder cannot be inside .git');

/** The default folder of the signed runner release inside the checkout. */
export const DEFAULT_RELEASE_DEST = 'runner-release/';

/** The folder of a copy_runner_release step without its trailing slash. */
export const releaseDestOf = (s: { dest: string }): string => s.dest.replace(/\/$/, '');

export const DeployStepSchema = z.discriminatedUnion('kind', [
  /** No Docker: back up pg/mysql/sqlite before anything changes; a failed backup stops the deploy. */
  z
    .object({
      kind: z.literal('direct_db_backup'),
      engine: z.enum(['postgres', 'mysql', 'sqlite']),
      /** postgres/mysql: the database name; sqlite: unused. */
      database: z
        .string()
        .regex(/^[A-Za-z0-9_]{1,63}$/)
        .optional(),
      /** sqlite: the database file. */
      sqliteFile: LocalPathSchema.optional(),
      dir: LocalPathSchema,
      keep: Keep,
    })
    .refine(
      (s) => s.engine === 'sqlite' || !!s.database,
      'A postgres or mysql backup needs the name of the database (without it the backup could be of the wrong one, or of nothing).',
    ),
  /** No Docker: put the approved version in `releases/<sha>`, link the shared files, run the build steps there. */
  z.object({ kind: z.literal('direct_prepare') }),
  /** No Docker: point `current` at the new release (atomic) and restart the app the way it was found. */
  z.object({ kind: z.literal('direct_switch') }),
  /** Back up the database before anything changes; a failed backup stops the deploy. */
  z.object({
    kind: z.literal('db_backup'),
    /** The compose service that runs the database (postgres). */
    service: ServiceNameSchema,
    dir: LocalPathSchema,
    /** Newest N backups of this environment to keep; 0 keeps all. */
    keep: Keep,
    /** Default: the container's own POSTGRES_USER / POSTGRES_DB. */
    dbUser: z
      .string()
      .regex(/^[A-Za-z0-9_]{1,63}$/)
      .optional(),
    dbName: z
      .string()
      .regex(/^[A-Za-z0-9_]{1,63}$/)
      .optional(),
  }),
  /** Save a copy of the server's `.env` before the image variable is changed. */
  z.object({ kind: z.literal('env_backup') }),
  /** Build the image from the approved commit on this computer. */
  z.object({ kind: z.literal('build_image_local') }),
  /** Copy the image to the server over ssh. */
  z.object({ kind: z.literal('ship_image_ssh') }),
  /** Point the server's `.env` at the new image. */
  z.object({ kind: z.literal('set_image_var') }),
  /** Name the new image in `docker-compose.guildwise.yml` next to the compose file (the compose file itself is never edited). */
  z.object({ kind: z.literal('write_override') }),
  /** Upload the image to the registry (after `build_image_local`). */
  z.object({ kind: z.literal('push_image_registry') }),
  /** The server downloads the new image from the registry. */
  z.object({ kind: z.literal('pull_image_ssh') }),
  /** Put the approved version's files on the server (no git sign-in is needed there). */
  z.object({ kind: z.literal('ship_source_ssh') }),
  /** The server builds the image from those files with `compose build` (only the app service). */
  z.object({ kind: z.literal('build_image_server') }),
  /** This computer: rebuild and restart only the app service. */
  z.object({
    kind: z.literal('compose_up_local'),
    /**
     * The other services of the compose file this environment starts when they are not running (never rebuilt, never
     * recreated). Absent: every service that is not under a profile.
     */
    companions: z.array(ServiceNameSchema).max(20).optional(),
  }),
  /** The server: restart only the app service. */
  z.object({ kind: z.literal('compose_up_remote') }),
  /**
   * Run a command in the app's image before the app is restarted, for example the database migrations
   * (`docker compose run --rm <service> <argv>`, the way the app itself runs). Needs the database backup before it.
   */
  z.object({
    kind: z.literal('compose_run'),
    label: z.string().min(1).max(120).default('Run database updates'),
    argv: z.array(z.string().max(500)).min(1).max(40),
    /** Default: the app service. */
    service: ServiceNameSchema.optional(),
  }),
  /** Developer: a command of your own (argv, no shell). Runs where the script runs, after the steps above it. */
  z.object({
    kind: z.literal('custom_command'),
    label: z.string().min(1).max(120),
    argv: z.array(z.string().max(500)).min(1).max(40),
    /** `server`: through ssh on the server (ssh setups only). */
    where: z.enum(['here', 'server']).default('here'),
  }),
  /** Copy the signed runner release that was checked for this place into the checkout, before the build. */
  z.object({
    kind: z.literal('copy_runner_release'),
    /** Relative to the checkout. */
    dest: CheckoutSubdirSchema.default(DEFAULT_RELEASE_DEST),
  }),
]);
export type DeployStep = z.infer<typeof DeployStepSchema>;
export type DeployStepKind = DeployStep['kind'];

/** The project's own deploy script, run by a generated wrapper that keeps the lock, the health wait and the rollback. */
export const OwnScriptSchema = z.object({
  path: VaultScriptPathSchema,
  sha256: Sha256HexSchema,
  /** Fixed arguments (no templates: the script reads AOM_DEPLOY_* from its environment). */
  args: z.array(OwnScriptArgSchema).max(10).default([]),
  /** Other compose services the script updates; with app.service they are put back when the update fails. */
  services: z.array(ServiceNameSchema).max(10).default([]),
});
export type OwnScript = z.infer<typeof OwnScriptSchema>;

export const SetupEnvSchema = z
  .object({
    name: EnvNameSchema,
    /** "Test copy", "Live site". */
    label: z.string().min(1).max(60),
    /** `deploy_targets.name` of the project (the "place"). */
    target: z.string().min(1).max(80),
    /** What the environment is for. Only drives defaults and badges; any number of environments of any role is allowed. */
    role: z.enum(['test', 'live', 'other']).optional(),
    /** `custom`: the script is hand-written; the compiler leaves its file alone. */
    mode: z.enum(['guided', 'custom']).default('guided'),
    hosting: z.enum(['this_computer', 'ssh']),
    /**
     * `docker` (default): the app is a Compose service. `direct`: the app runs on the machine itself (a systemd unit, pm2, or a
     * command of the person's own) and `direct` below says how. For a direct environment `app.composeFile` holds the app
     * folder (`direct.appDir`), `app.service` the unit or process name and `app.imageName` the app's name: they are only labels.
     */
    runtime: z.enum(['docker', 'direct']).optional(),
    direct: DirectAppSchema.optional(),
    /** The ssh alias of the server (display and probing; the script reads it from `AOM_DEPLOY_HOST`). */
    host: SshAliasSchema.optional(),
    app: SetupAppSchema,
    steps: z.array(DeployStepSchema).max(20),
    health: RunHealthSchema.default({ kind: 'none', graceSec: 3 }),
    healthTimeoutSec: z.number().int().min(10).max(900).default(120),
    /** Put the previous image back when the health check fails (the database is never rolled back). */
    rollback: z.boolean().default(true),
    trigger: z.array(TriggerSchema).min(1).max(3).default(['on_request']),
    releasedBy: ReleasedBySchema.default('owner'),
    gate: z.union([z.literal('none'), z.string().min(1).max(60), GateSchema]).default('none'),
    secrets: z.array(z.string().regex(SECRET_NAME)).max(30).default([]),
    envFile: SetupEnvFileSchema.optional(),
    timeoutSec: z.number().int().min(60).max(21_600).default(1800),
    /** Run the project's own vault script instead of Guildwise's steps (this computer, Docker only). */
    ownScript: OwnScriptSchema.optional(),
  })
  .superRefine((e, ctx) => {
    for (const m of validateEnvShape(e)) ctx.addIssue({ code: 'custom', message: m });
    if (e.health.kind === 'http' && !HealthUrlSchema.safeParse(e.health.url).success)
      ctx.addIssue({
        code: 'custom',
        path: ['health', 'url'],
        message: 'an address like https://app.example.com/ready',
      });
  });
export type SetupEnv = z.infer<typeof SetupEnvSchema>;

export const DeliverySetupSchema = z
  .object({
    version: z.literal(SETUP_VERSION).default(SETUP_VERSION),
    generator: z.string().max(40).default(SETUP_GENERATOR),
    environments: z.array(SetupEnvSchema).min(1).max(12),
  })
  .superRefine((s, ctx) => {
    const names = s.environments.map((e) => e.name);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup)
      ctx.addIssue({ code: 'custom', path: ['environments'], message: `environment ${dup} is listed twice` });
  });
export type DeliverySetup = z.infer<typeof DeliverySetupSchema>;

/** The steps each kind of hosting may contain. */
const ALLOWED: Record<SetupEnv['hosting'], DeployStepKind[]> = {
  this_computer: ['copy_runner_release', 'db_backup', 'compose_run', 'compose_up_local', 'custom_command'],
  ssh: [
    'copy_runner_release',
    'db_backup',
    'env_backup',
    'build_image_local',
    'ship_image_ssh',
    'set_image_var',
    'write_override',
    'push_image_registry',
    'pull_image_ssh',
    'ship_source_ssh',
    'build_image_server',
    'compose_run',
    'compose_up_remote',
    'custom_command',
  ],
};

const DIRECT_KINDS: DeployStepKind[] = [
  'direct_db_backup',
  'direct_prepare',
  'direct_switch',
  'custom_command',
];

/** Plain-words problems with an environment whose app runs directly on the machine. */
function validateDirectShape(
  e: Pick<SetupEnv, 'hosting' | 'steps' | 'rollback' | 'health' | 'host'> & { direct?: SetupEnv['direct'] },
): string[] {
  const out: string[] = [];
  const d = e.direct;
  if (!d) return ['An app that runs directly needs its folder and the way it is restarted.'];
  if (e.hosting === 'ssh') {
    if (!e.host) out.push('A server needs the name of the server.');
    if (
      !RemotePathSchema.safeParse(d.appDir).success ||
      (d.currentLink && !RemotePathSchema.safeParse(d.currentLink).success)
    )
      out.push('On a server the app folder needs a full path like /home/you/app.');
  }
  const kinds = e.steps.map((s) => s.kind);
  for (const k of kinds)
    if (!DIRECT_KINDS.includes(k))
      out.push(`The step "${k}" belongs to apps that run in Docker, not to this one.`);
  for (const k of ['direct_db_backup', 'direct_prepare', 'direct_switch'] as const)
    if (kinds.filter((x) => x === k).length > 1) out.push(`The step "${k}" appears twice.`);
  for (const need of ['direct_prepare', 'direct_switch'] as const)
    if (!kinds.includes(need)) out.push(`An app that runs directly needs the step "${need}".`);
  const at = (k: DeployStepKind) => kinds.indexOf(k);
  if (kinds.includes('direct_db_backup') && at('direct_db_backup') > at('direct_prepare'))
    out.push('The database backup must come before the new version is put in place.');
  if (
    kinds.includes('direct_prepare') &&
    kinds.includes('direct_switch') &&
    at('direct_prepare') > at('direct_switch')
  )
    out.push('The new version must be prepared before the app is switched to it.');
  const m = d.manager;
  if (m.kind === 'systemd' && m.scope === 'user' && m.sudo) out.push('A user service never needs sudo.');
  if (d.adoptFolder && !d.currentLink)
    out.push('Turning a folder into the first release needs the folder (the link path).');
  if (d.currentLink && d.currentLink.startsWith(`${d.appDir}/releases`))
    out.push('The link cannot be inside the releases folder.');
  if (e.rollback && e.health.kind !== 'http')
    out.push(
      'Automatic rollback needs a web address (http) health check, so the script can see the site is healthy.',
    );
  return out;
}

export type UpdateMethod = 'ship' | 'registry' | 'build_on_server';

/** Which way a server environment gets its new version (derived from its steps; absent steps mean the original copy method). */
export function updateMethodOf(e: Pick<SetupEnv, 'steps'>): UpdateMethod {
  const kinds = e.steps.map((s) => s.kind);
  if (kinds.includes('build_image_server') || kinds.includes('ship_source_ssh')) return 'build_on_server';
  if (kinds.includes('pull_image_ssh')) return 'registry';
  return 'ship';
}

/** The full image name of an environment, registry included. */
export const fullImageName = (a: Pick<SetupApp, 'imageName' | 'registry'>): string =>
  a.registry ? `${a.registry}/${a.imageName}` : a.imageName;

/** The shape of an environment that runs the project's own deploy script. */
function validateOwnScriptShape(
  e: Pick<SetupEnv, 'hosting' | 'steps' | 'app' | 'rollback' | 'health'> & {
    runtime?: SetupEnv['runtime'];
    direct?: SetupEnv['direct'];
    ownScript?: SetupEnv['ownScript'];
  },
): string[] {
  const own = e.ownScript;
  if (!own) return [];
  if (e.hosting !== 'this_computer' || e.runtime === 'direct' || e.direct)
    return ['Your own deploy script is available for apps in Docker on this computer for now.'];
  const out: string[] = [];
  const kinds = e.steps.map((s) => s.kind);
  for (const k of kinds)
    if (k !== 'db_backup') out.push(`Your own script does the update: remove the step "${k}".`);
  if (kinds.filter((k) => k === 'db_backup').length > 1) out.push('The step "db_backup" appears twice.');
  if (e.app.build || e.app.alsoRebuild)
    out.push("Build settings belong to Guildwise's steps, not to your own script.");
  if (own.services.includes(e.app.service))
    out.push(`"${e.app.service}" is the app itself: it is always put back when the update fails.`);
  if (new Set(own.services).size !== own.services.length) out.push('A service is listed twice.');
  if (!e.app.composeFile.startsWith('~') && !e.app.composeFile.startsWith('/'))
    out.push('The compose file must be a full path.');
  if (e.rollback && e.health.kind !== 'http')
    out.push(
      'Automatic rollback needs a web address (http) health check, so the script can see the site is healthy.',
    );
  return out;
}

/** Plain-words problems with the shape of one environment (not with single values: the schema reports those). */
export function validateEnvShape(
  e: Pick<SetupEnv, 'hosting' | 'steps' | 'app' | 'rollback' | 'health' | 'host' | 'mode'> & {
    name?: string;
    runtime?: SetupEnv['runtime'];
    direct?: SetupEnv['direct'];
    ownScript?: SetupEnv['ownScript'];
  },
): string[] {
  if (e.mode === 'custom') return [];
  if (e.ownScript) return validateOwnScriptShape(e);
  if (e.runtime === 'direct')
    return [
      ...validateDirectShape(e),
      ...(e.app.build || e.app.alsoRebuild ? ['Build settings belong to an app that runs in Docker.'] : []),
    ];
  if (e.direct)
    return ['Settings for an app that runs directly belong to an environment that runs directly.'];
  const out: string[] = validateBuildShape(e);
  const kinds = e.steps.map((s) => s.kind);
  for (const k of kinds)
    if (!ALLOWED[e.hosting].includes(k))
      out.push(
        e.hosting === 'ssh'
          ? `The step "${k}" belongs to deploying on this computer, not on a server.`
          : `The step "${k}" belongs to deploying on a server, not on this computer.`,
      );
  const once = (k: DeployStepKind) => kinds.filter((x) => x === k).length > 1;
  for (const k of ALLOWED[e.hosting])
    if (k !== 'custom_command' && once(k)) out.push(`The step "${k}" appears twice.`);
  if (e.hosting === 'this_computer') {
    if (!kinds.includes('compose_up_local')) out.push('Add the step that restarts the app on this computer.');
    if (e.app.composeFile.startsWith('~') === false && !e.app.composeFile.startsWith('/'))
      out.push('The compose file must be a full path.');
  } else {
    if (e.app.composeFile.startsWith('~'))
      out.push('On a server the compose file needs a full path like /opt/app/docker-compose.yml.');
    if (!e.host) out.push('A server deploy needs the name of the server.');
    const method = updateMethodOf({ steps: e.steps });
    const envSwitch = anyImageVar(e.app);
    const switchStep: DeployStepKind = envSwitch ? 'set_image_var' : 'write_override';
    const wrongSwitch: DeployStepKind = envSwitch ? 'write_override' : 'set_image_var';
    if (kinds.includes(wrongSwitch))
      out.push(
        envSwitch
          ? 'The version is named in the settings file (.env), so the override file step does not belong here.'
          : 'No settings line is named for the image, so the step that edits .env does not belong here: the new version is named in an override file.',
      );
    const chain: DeployStepKind[] =
      method === 'build_on_server'
        ? ['ship_source_ssh', 'build_image_server', switchStep, 'compose_up_remote']
        : method === 'registry'
          ? [
              ...(kinds.includes('build_image_local') || kinds.includes('push_image_registry')
                ? (['build_image_local', 'push_image_registry'] as DeployStepKind[])
                : []),
              'pull_image_ssh',
              switchStep,
              'compose_up_remote',
            ]
          : ['build_image_local', 'ship_image_ssh', switchStep, 'compose_up_remote'];
    for (const need of chain)
      if (!kinds.includes(need)) out.push(`A server deploy needs the step "${need}".`);
    if (method === 'registry' && !e.app.registry)
      out.push('Name the registry the new version is pulled from.');
    if (method !== 'registry' && e.app.registry)
      out.push('A registry address only belongs to the registry method.');
    const order = (k: DeployStepKind) => kinds.indexOf(k);
    if (
      chain.every((k) => kinds.includes(k)) &&
      chain.some((k, i) => i > 0 && order(chain[i - 1] as DeployStepKind) > order(k))
    )
      out.push(
        method === 'build_on_server'
          ? 'The steps must run in this order: copy the files, build, switch the image, restart the app.'
          : method === 'registry'
            ? 'The steps must run in this order: build, upload, download on the server, switch the image, restart the app.'
            : 'The steps must run in this order: build, copy to the server, switch the image, restart the app.',
      );
    if (kinds.includes('env_backup') && !envSwitch)
      out.push('There is no settings line to save a copy of: the settings-file backup does not belong here.');
    if (kinds.includes('env_backup') && order('env_backup') > order(switchStep))
      out.push('The settings file must be saved before the image is switched.');
  }
  const bk = kinds.indexOf('db_backup');
  const up = kinds.findIndex((k) => k === 'compose_up_local' || k === 'compose_up_remote');
  if (bk >= 0 && up >= 0 && bk > up) out.push('The database backup must come before the app is restarted.');
  const runs = kinds.indexOf('compose_run');
  if (runs >= 0) {
    if (up >= 0 && runs > up) out.push('The database updates must run before the app is restarted.');
    if (bk >= 0 && runs < bk) out.push('The database backup must come before the database updates.');
    if (bk < 0) out.push('Back up the database before running database updates.');
    const arrive = ['ship_image_ssh', 'pull_image_ssh', 'build_image_server'].find((k) =>
      kinds.includes(k as DeployStepKind),
    );
    if (e.hosting === 'ssh' && arrive && runs < kinds.indexOf(arrive as DeployStepKind))
      out.push('The new app must be on the server before the database updates run.');
  }
  out.push(...validateReleaseCopyShape(e.hosting, e.steps));
  if (e.rollback && e.health.kind !== 'http')
    out.push(
      'Automatic rollback needs a web address (http) health check, so the script can see the site is healthy.',
    );
  return out;
}

/** The copy of the signed runner release comes before every build, which happens on this computer. */
function validateReleaseCopyShape(hosting: SetupEnv['hosting'], steps: DeployStep[]): string[] {
  const kinds = steps.map((s) => s.kind);
  const at = kinds.indexOf('copy_runner_release');
  if (at < 0) return [];
  const out: string[] = [];
  const before = 'The signed release of the Guildwise app must be copied before the app is built.';
  if (hosting === 'this_computer') {
    if (kinds.some((k, i) => (k === 'compose_up_local' || k === 'compose_run') && i < at)) out.push(before);
    return out;
  }
  if (updateMethodOf({ steps }) === 'build_on_server') {
    out.push(
      'The signed release of the Guildwise app is copied into the build on this computer. A server that builds the app itself never gets it: choose Build here and copy it.',
    );
    return out;
  }
  if (!kinds.includes('build_image_local')) {
    out.push(
      'Copying the signed release of the Guildwise app needs the step that builds the image on this computer.',
    );
    return out;
  }
  if (kinds.indexOf('build_image_local') < at) out.push(before);
  return out;
}

/** Plain-words problems with the build settings (arguments, target, other services) of a Docker environment. */
function validateBuildShape(e: Pick<SetupEnv, 'hosting' | 'steps' | 'app'>): string[] {
  const out: string[] = [];
  const a = e.app;
  const builds: Array<{ service: string; build?: ServiceBuild }> = [
    { service: a.service, build: a.build },
    ...(a.alsoRebuild ?? []),
  ];
  for (const b of builds) {
    const names = (b.build?.args ?? []).map((x) => x.name);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) out.push(`The build argument ${dup} of "${b.service}" is listed twice.`);
    const ids = (b.build?.mounts ?? []).map((x) => x.id);
    const dupId = ids.find((n, i) => ids.indexOf(n) !== i);
    if (dupId) out.push(`The secret mount ${dupId} of "${b.service}" is listed twice.`);
    for (const id of new Set(ids))
      if (names.includes(id))
        out.push(
          `${id} of "${b.service}" is both a build argument and a secret mount: a build argument is kept in the image history, so give it one kind only.`,
        );
  }
  // one compose secret per id across the environment, so one id reads one secret
  const seen = new Map<string, { service: string; secret: string }>();
  for (const b of builds)
    for (const m of b.build?.mounts ?? []) {
      const first = seen.get(m.id);
      if (!first) seen.set(m.id, { service: b.service, secret: m.secret });
      else if (first.secret !== m.secret && first.service !== b.service)
        out.push(
          `The secret mount ${m.id} reads ${first.secret} in "${first.service}" but ${m.secret} in "${b.service}": one name, one secret.`,
        );
    }
  const extra = a.alsoRebuild ?? [];
  const dbServices = e.steps.flatMap((s) => (s.kind === 'db_backup' ? [s.service] : []));
  extra.forEach((x, i) => {
    if (x.service === a.service)
      out.push(
        `"${x.service}" is the app itself: it is always rebuilt, so it does not belong in the other parts.`,
      );
    else if (extra.findIndex((y) => y.service === x.service) !== i)
      out.push(`"${x.service}" is listed twice in the other parts to rebuild.`);
    if (dbServices.includes(x.service))
      out.push(`"${x.service}" runs the database: it is backed up, never rebuilt.`);
    if (x.imageName === a.imageName)
      out.push(`"${x.service}" needs its own image name (not the app's ${a.imageName}).`);
    else if (extra.findIndex((y) => y.imageName === x.imageName) !== i)
      out.push(`The image name ${x.imageName} is used by two parts.`);
  });
  for (const x of extra)
    if (x.imageVar !== undefined && !EnvVarNameSchema.safeParse(x.imageVar).success)
      out.push(
        `"${x.service}": the settings line ${x.imageVar || '(empty)'} is not a valid name (UPPER_SNAKE_CASE, like WORKER_IMAGE).`,
      );
  const lines = [
    ...(a.imageVar ? [{ service: a.service, v: a.imageVar }] : []),
    ...extra.flatMap((x) => (x.imageVar ? [{ service: x.service, v: x.imageVar }] : [])),
  ];
  lines.forEach((l, i) => {
    const first = lines.findIndex((y) => y.v === l.v);
    if (first !== i)
      out.push(
        `"${l.service}" uses the settings line ${l.v}, which "${lines[first]?.service}" already uses: each part needs its own line.`,
      );
  });
  if (e.hosting === 'this_computer' && extra.some((x) => x.imageVar !== undefined))
    out.push('A settings line per part is only used on a server.');
  if (e.hosting === 'ssh') {
    const method = updateMethodOf(e);
    const extraBuild = (a.alsoRebuild ?? []).some((x) => !!x.build);
    // build on the server: the argument values travel on the ssh connection's input, never on a command line
    if (
      (a.build || extraBuild) &&
      method !== 'build_on_server' &&
      !e.steps.some((s) => s.kind === 'build_image_local')
    )
      out.push('Build settings need a step that builds the image on this computer.');
  }
  return out;
}

const allBuilds = (env: Pick<SetupEnv, 'app'>): Array<ServiceBuild | undefined> => [
  env.app.build,
  ...(env.app.alsoRebuild ?? []).map((x) => x.build),
];

/**
 * The deploy secrets that build settings name, in order, without repeats: the build arguments' secrets first, then the
 * secret mounts' secrets (so an environment without secret mounts lists exactly what it did before).
 */
export function buildSecretNames(env: Pick<SetupEnv, 'app'>): string[] {
  const builds = allBuilds(env);
  const all = builds.flatMap((b) => (b?.args ?? []).flatMap((x) => (isSecretArg(x) ? [x.secret] : [])));
  const mounts = builds.flatMap((b) => (b?.mounts ?? []).map((m) => m.secret));
  return [...new Set([...all, ...mounts])];
}

/** Does any build of this environment have secret mounts? */
export const hasBuildMounts = (env: Pick<SetupEnv, 'app'>): boolean =>
  allBuilds(env).some((b) => !!b?.mounts?.length);

/** The secret mounts of the environment, in order, one per id (the first occurrence wins): one compose secret per id. */
export function buildMountIds(env: Pick<SetupEnv, 'app'>): BuildMount[] {
  const out: BuildMount[] = [];
  for (const b of allBuilds(env))
    for (const m of b?.mounts ?? [])
      if (!out.some((x) => x.id === m.id)) out.push({ id: m.id, secret: m.secret });
  return out;
}

/** Does this environment use build settings (arguments, a target or other services)? Absent: the scripts are as before. */
export const hasBuildSettings = (env: Pick<SetupEnv, 'app'>): boolean =>
  !!env.app.build || !!env.app.alsoRebuild;

export type SetupParse = { ok: true; setup: DeliverySetup } | { ok: false; error: string };

export function parseSetup(raw: unknown): SetupParse {
  const r = DeliverySetupSchema.safeParse(raw);
  if (r.success) return { ok: true, setup: r.data };
  return {
    ok: false,
    error: r.error.issues
      .map((i) => `${i.path.join('.') || 'setup'}: ${i.message}`)
      .join('; ')
      .slice(0, 800),
  };
}

export function parseSetupText(text: string): SetupParse {
  try {
    return parseSetup(JSON.parse(text));
  } catch (err) {
    return {
      ok: false,
      error: `setup.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------------------------------- plain words

/** One line about a step, for the "Each update will" list. */
export function describeSetupStep(s: DeployStep, env: Pick<SetupEnv, 'app' | 'hosting'>): string {
  if (env.hosting === 'ssh' && env.app.alsoRebuild) {
    const names = [env.app.service, ...env.app.alsoRebuild.map((x) => x.service)]
      .map((x) => `"${x}"`)
      .join(', ');
    switch (s.kind) {
      case 'build_image_local':
        return `Build ${names} from the approved version on this computer, each as its own image. If a build fails, nothing is switched.`;
      case 'ship_image_ssh':
        return 'Copy each new image to the server (skipped if it is already there).';
      case 'push_image_registry':
        return `Upload the new images of ${names} to the registry (${env.app.registry ?? 'registry'}), each under its own name. If an upload fails, nothing is switched.`;
      case 'pull_image_ssh':
        return `The server downloads the new image of each of ${names} from the registry (each skipped if it is already there). If a download fails, nothing is switched.`;
      case 'write_override':
        return `Switch the server to the new versions by naming every image of ${names} together in docker-compose.guildwise.yml next to your compose file (your own compose file is not edited). The images each part ran before are written next to it first, and every part goes back together if an update fails.`;
      case 'set_image_var': {
        const units = [{ service: env.app.service, imageVar: env.app.imageVar }, ...env.app.alsoRebuild];
        const vars = units.flatMap((u) => (u.imageVar ? [u.imageVar] : []));
        const ov = units.filter((u) => !u.imageVar).map((u) => `"${u.service}"`);
        return `Switch the server to the new versions of ${names} together: only the ${vars.join(', ')} ${vars.length > 1 ? 'lines' : 'line'} of its settings file (.env) change${ov.length ? `, and ${ov.join(', ')} ${ov.length > 1 ? 'are' : 'is'} named in docker-compose.guildwise.yml next to your compose file` : ''}. The lines and images each part had before are recorded next to it first, and every part goes back together if an update fails.`;
      }
      case 'build_image_server':
        return `The server builds ${names} from those files.`;
      case 'compose_up_remote':
        if (anyImageVar(env.app))
          return `Restart only ${names} on the server from your own compose files, together (nothing else is stopped). If one of them does not start or is unhealthy, all of them go back.`;
        return `Restart only ${names} on the server, together (nothing else is stopped). If one of them does not start or is unhealthy, all of them go back.`;
      default:
        break;
    }
  }
  switch (s.kind) {
    case 'db_backup':
      return `Back up the database (${s.service}) to ${s.dir}${s.keep ? `, keeping the newest ${s.keep}` : ''}. If the backup fails, nothing else happens.`;
    case 'env_backup':
      return 'Save a copy of the server’s settings file (.env) next to it.';
    case 'build_image_local':
      return `Build the app from the approved version on this computer (${env.app.imageName}:<version>).`;
    case 'ship_image_ssh':
      return 'Copy the new app image to the server (skipped if it is already there).';
    case 'set_image_var':
      return `Switch the server to the new version (only the ${env.app.imageVar ?? 'image'} line of its settings file changes).`;
    case 'direct_db_backup':
      return `Back up the database (${s.engine}) to ${s.dir}${s.keep ? `, keeping the newest ${s.keep}` : ''}. If the backup fails, nothing else happens.`;
    case 'direct_prepare':
      return 'Put the approved version in its own new folder next to the running one, link the shared files and run the build steps there. The running app is not touched.';
    case 'direct_switch':
      return 'Point "current" at the new folder in one step and restart the app the way it was found. If it does not answer, "current" goes back to the earlier folder and the app is restarted again.';
    case 'write_override':
      return `Switch the server to the new version by naming it in docker-compose.guildwise.yml next to your compose file (your own compose file is not edited). That file stays on the server and keeps the app on the version Guildwise last released; delete it to hand the version back to your compose file. If an update has to go back and the file did not exist before, it is removed again.`;
    case 'push_image_registry':
      return `Upload the new image to the registry (${env.app.registry ?? 'registry'}).`;
    case 'pull_image_ssh':
      return 'The server downloads the new image from the registry (skipped if it is already there).';
    case 'ship_source_ssh':
      return 'Put the approved version’s files on the server (in their own folder; nothing there is overwritten).';
    case 'build_image_server':
      return `The server builds the new image from those files (only "${env.app.service}" is built).`;
    case 'compose_up_local': {
      // a saved list is where one-time services are ticked; without one, none runs
      const jobs = s.companions?.length
        ? ' Ticked services that run once (such as a migration) run first, once for each new version, with that version; if one fails, the update stops and the running version stays.'
        : '';
      if (env.app.alsoRebuild)
        return `Rebuild ${[env.app.service, ...env.app.alsoRebuild.map((x) => x.service)].map((x) => `"${x}"`).join(', ')} on this computer from the approved version, then restart only those (nothing else is stopped). If a build fails, nothing is switched.${jobs}`;
      return `Rebuild and restart only "${env.app.service}" on this computer, from the approved version (nothing else is stopped).${jobs}`;
    }
    case 'compose_up_remote':
      return `Restart only "${env.app.service}" on the server (nothing else is stopped).`;
    case 'compose_run':
      return `${s.label}: run ${s.argv.join(' ')} with the new version of the app, before it is restarted. The database is not rolled back if a later step fails.`;
    case 'custom_command':
      return `${s.label} (your own command: ${s.argv.join(' ')}).`;
    case 'copy_runner_release':
      return `Copy the signed release of the Guildwise app that was checked for this place into ${s.dest} of the approved version, before it is built. If no signed release was prepared for this deploy, the update stops before anything is built.`;
  }
}

/** The implicit steps around the explicit ones, in plain words. */
export function implicitStepText(env: Pick<SetupEnv, 'rollback' | 'health' | 'app'>): {
  before: string[];
  after: string[];
} {
  const before = [
    'Skip everything if this version is already running and healthy.',
    'Make sure no other deploy of this environment is running.',
  ];
  const after: string[] = [];
  if (env.health.kind === 'http')
    after.push(
      `Check the site answers (${env.health.url.replace('${appUrl}', env.app.appUrl ?? 'the app address')})${env.rollback ? ', and put the previous version back if it does not. The database is never rolled back automatically' : ''}.`,
    );
  return { before, after };
}
