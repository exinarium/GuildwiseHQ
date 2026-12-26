import { SCAN_CLI_FLAGS } from './cli-flags.ts';
import { DEVOPS_OUTCOME_APPROVAL, DEVOPS_OUTCOME_DONE, type DevopsShift } from './index.ts';

const Q = SCAN_CLI_FLAGS['devops-question'].values;

/**
 * The `aom` commands a read-only scan may run. One definition, read by the runner's scan guard (a command not here is
 * refused), the runner's scan IPC allowlist (`rpc`) and the scan instructions (`usage`: only these are offered). The
 * flags the CLI reads for each one are declared in `cli-flags.ts`; the guard allows those or a subset.
 */
export const DEVOPS_SCAN_COMMANDS = [
  {
    command: 'setup propose',
    rpc: 'setup.propose',
    usage: 'aom setup propose --area run|deploy --file <path>',
    what: 'submit the proposal (a JSON file in your scratch directory); when it is refused, fix the file and submit it again',
  },
  {
    command: 'deploy probe',
    rpc: 'deploy.probe',
    usage: 'aom deploy probe --local | --ssh-hosts | --target <deploy target name> --dir <folder>',
    what: 'fixed read-only probes of Docker on this computer or of a server of this project',
  },
  {
    command: 'deploy status',
    rpc: 'deploy.status',
    usage: 'aom deploy status [--project <KEY>] [--run <id>]',
    what: "the project's deploys, read-only",
  },
  {
    command: 'devops-done',
    outcome: DEVOPS_OUTCOME_DONE,
    usage: 'aom devops-done',
    what: 'end the request (see How to report)',
  },
  // Its flags come from SCAN_CLI_FLAGS. `asks` is not a scan outcome: How to report lists only `devops_done`, and a
  // question reports through `devops_approval` with a "Question:" action.
  {
    command: 'devops-question',
    asks: DEVOPS_OUTCOME_APPROVAL,
    usage: `aom devops-question --${Q.text} "<the question>" --${Q.reason} "<what you checked and the options>"`,
    what: 'only when the scan cannot go on without an answer (for example which of two folders is the app); it ends this shift and the scan resumes with the answer. Questions about the proposal itself go in its `questions`',
  },
  // Allowed by the guard only as `list` or with --dry-run; not offered.
  { command: 'repair' },
] as const;

export type DevopsScanCommand = (typeof DEVOPS_SCAN_COMMANDS)[number];
export type DevopsScanCommandName = DevopsScanCommand['command'];
type OfferedScanCommand = Extract<DevopsScanCommand, { usage: string }>;
/** Every scan command declares the flags the CLI reads for it (a new scan command without them fails typecheck). */
export const SCAN_COMMAND_FLAGS: Readonly<
  Record<DevopsScanCommandName, (typeof SCAN_CLI_FLAGS)[DevopsScanCommandName]>
> = SCAN_CLI_FLAGS;

/** The scan commands the instructions offer. */
export const devopsScanOffered = (): OfferedScanCommand[] =>
  DEVOPS_SCAN_COMMANDS.filter((c): c is OfferedScanCommand => 'usage' in c);

/** The outcomes a scan may report: those of the commands it is offered (today `devops_done`). */
export const DEVOPS_SCAN_OUTCOMES: readonly string[] = devopsScanOffered().flatMap((c) =>
  'outcome' in c ? [c.outcome] : [],
);

/** The runner verbs a scan may call: the commands' own, plus the guard hook's audit. */
export const DEVOPS_SCAN_RPC: readonly string[] = [
  ...DEVOPS_SCAN_COMMANDS.flatMap((c) => ('rpc' in c ? [c.rpc] : [])),
  'devops.audit',
];

/** A "Scan with DevOps" request (read-only). */
export const isDevopsScan = (d: Pick<DevopsShift, 'scan' | 'scanKind'>): boolean => !!(d.scan || d.scanKind);
