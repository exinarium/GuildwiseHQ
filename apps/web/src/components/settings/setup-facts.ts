import type { AiRuntimeTile, GitConnection, IntegrationStatus } from '@aom/shared';
import { AI_SERVICES, aiServiceFacts } from '../../lib/ai-accounts.ts';
import { CODE_HOSTS, codeHostFacts } from '../../lib/code-hosting.ts';
import type { SetupState } from '../../lib/service-home.ts';
import { AI_WORDS } from './ai-accounts-words.ts';
import { CODE_WORDS } from './code-hosting-words.ts';

export type SetupFact = { label: string; state: SetupState };

/** The code hosts of one computer as status-block facts, labelled as on Settings > Code hosting. */
export function codeSetupFacts(
  statuses: IntegrationStatus[] | undefined,
  git: GitConnection[] | undefined,
): SetupFact[] {
  const facts = codeHostFacts(statuses, git);
  return CODE_HOSTS.map((h) => ({ label: CODE_WORDS.hostLabel[h], state: facts[h].state }));
}

/** The AI services of one computer as status-block facts, labelled as on Settings > AI accounts. */
export function aiSetupFacts(
  statuses: IntegrationStatus[] | undefined,
  tiles: AiRuntimeTile[] | undefined,
): SetupFact[] {
  const facts = aiServiceFacts(statuses, tiles);
  return AI_SERVICES.map((s) => ({ label: AI_WORDS.serviceLabel[s], state: facts[s].state }));
}
