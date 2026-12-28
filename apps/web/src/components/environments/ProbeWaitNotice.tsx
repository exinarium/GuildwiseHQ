import type { ComputerWaitDto } from '@aom/shared';
import { ComputerWaitNotice } from '../ComputerWaitNotice.tsx';
import { HEALTH_WORDS } from '../health/words.ts';
import type { ProbeFlow } from './useProbeFlow.ts';

/** A look ended without an answer: the computer is not connected, or it gave none within the limit. */
export function probeNoticeShown(flow: ProbeFlow): boolean {
  return flow.phase === 'not_connected' || flow.phase === 'no_answer';
}

/** The end of a look that got no answer: the computer-wait notice for "not connected" / "has not answered", with Try again. */
export function ProbeWaitNotice({ flow, testId = 'probe-wait' }: { flow: ProbeFlow; testId?: string }) {
  if (!flow.asked || (flow.phase !== 'not_connected' && flow.phase !== 'no_answer')) return null;
  const w = flow.computer;
  const wait: ComputerWaitDto = {
    state: flow.phase,
    since: flow.asked.at,
    computer: w
      ? {
          workstationId: w.id,
          name: w.name,
          online: w.connected,
          holdId: null,
          reason: null,
          approveCommand: null,
          deskItemId: null,
          expiresAt: null,
        }
      : null,
  };
  return (
    <ComputerWaitNotice
      wait={wait}
      doing="look"
      onSaveAgain={flow.retry}
      saveAgainLabel={HEALTH_WORDS.tryAgain}
      testId={testId}
    />
  );
}
