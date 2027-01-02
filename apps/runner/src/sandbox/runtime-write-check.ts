import { join } from 'node:path';
import { toolchainsRoot } from '../toolchain/user-install.ts';
import { type ProbeBox, probeAgentBoxWrites } from './agent-box-probe.ts';
import { BoxWriteCheck, type WriteCheckQueue } from './box-write-check.ts';
import { probeTargets } from './write-probe.ts';

/**
 * The write check of a runtime whose sessions run in the runner's box (Codex, the Gemini CLI, opencode): the same two
 * session configurations and targets as the Claude Code check, in the box the runtime's own session builder makes.
 */
export function runtimeWriteCheck(o: {
  /** The id in the stored key ('codex', 'gemini', 'opencode'). */
  runtime: string;
  /** The name in messages ('Codex', 'Gemini CLI', 'opencode'). */
  label: string;
  root: string | undefined;
  /** The home of the account the runner runs as. */
  accountHome: () => string;
  /** The folder of the runtime's real binary, when it resolves. */
  cliInstallDir: () => string | undefined;
  /** The runtime's session box around the probe command. */
  box: ProbeBox;
  /** Test hook: the probe (default: `probeAgentBoxWrites`). */
  writeProbe?: typeof probeAgentBoxWrites;
  queue?: WriteCheckQueue;
}): BoxWriteCheck | undefined {
  const root = o.root;
  if (!root) return undefined;
  return new BoxWriteCheck({
    runtime: o.runtime,
    label: o.label,
    root,
    ...(o.queue ? { queue: o.queue } : {}),
    probe: (version) => {
      const home = o.accountHome();
      const tc = toolchainsRoot(home);
      let cliDir: string | undefined;
      try {
        cliDir = o.cliInstallDir();
      } catch {
        cliDir = undefined;
      }
      return (o.writeProbe ?? probeAgentBoxWrites)({
        workRoot: join(root, 'state', 'write-probe-work'),
        targets: probeTargets({
          accountHome: home,
          runnerRoot: root,
          toolchainsRoot: tc,
          ...(cliDir ? { cliInstallDir: cliDir } : {}),
        }),
        toolchainReadDirs: [tc],
        runtime: o.label,
        version,
        box: o.box,
      });
    },
  });
}
