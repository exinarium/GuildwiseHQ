type FlagMap = Readonly<Record<string, string>>;

/**
 * The flags the `aom` CLI reads for the commands a read-only DevOps scan may run. The CLI handlers take their flag names
 * from here and the runner's scan guard allows these or a subset, so the guard can never allow a flag the CLI does not
 * read, nor refuse one it needs. Keys: what the handler means; values: the flag name on the command line.
 */
export const SCAN_CLI_FLAGS = {
  'setup propose': { switches: {}, values: { area: 'area', file: 'file' } },
  'deploy probe': {
    switches: { local: 'local', sshHosts: 'ssh-hosts' },
    values: { host: 'host', target: 'target', composeFile: 'compose-file', dir: 'dir', url: 'url' },
  },
  // the run/trial/status branch of `aom deploy` reads these (only `status` is a scan command)
  'deploy status': {
    switches: {},
    values: {
      env: 'env',
      project: 'project',
      commit: 'commit',
      target: 'target',
      reason: 'reason',
      run: 'run',
    },
  },
  'devops-done': {
    switches: {},
    values: {
      summary: 'summary',
      summaryFile: 'summary-file',
      commandsFile: 'commands-file',
      command: 'command',
    },
  },
  'devops-question': { switches: {}, values: { text: 'text', reason: 'reason' } },
  repair: {
    switches: { dryRun: 'dry-run', online: 'online' },
    values: {
      to: 'to',
      path: 'path',
      lock: 'lock',
      ref: 'ref',
      id: 'id',
      shift: 'shift',
      check: 'check',
      wait: 'wait',
    },
  },
} as const satisfies Record<string, { switches: FlagMap; values: FlagMap }>;

export type ScanCliCommand = keyof typeof SCAN_CLI_FLAGS;
type Switches<C extends ScanCliCommand> = (typeof SCAN_CLI_FLAGS)[C]['switches'];
type Values<C extends ScanCliCommand> = (typeof SCAN_CLI_FLAGS)[C]['values'];
/** A switch name the CLI reads for `C`. */
export type ScanCliSwitch<C extends ScanCliCommand> = Switches<C>[keyof Switches<C>];
/** A value flag name the CLI reads for `C`. */
export type ScanCliValue<C extends ScanCliCommand> = Values<C>[keyof Values<C>];

/** Every flag name the CLI reads for `c`. */
export const scanCliFlagNames = (c: ScanCliCommand): { switches: string[]; values: string[] } => ({
  switches: Object.values(SCAN_CLI_FLAGS[c].switches),
  values: Object.values(SCAN_CLI_FLAGS[c].values),
});
