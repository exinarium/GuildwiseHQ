import { CREW_ROLE_LINES } from '@aom/shared';
import { CEO_DOES, CEO_TITLE, DEVOPS_DOES, DEVOPS_NOTE } from './words.ts';

export interface RoleLine {
  title: string;
  does: string;
}

const firstSentence = (s: string): string => {
  const m = s.trim().match(/^.*?[.!?](?=\s|$)/);
  return (m ? m[0] : s.trim()).slice(0, 160);
};

/** Title and "does" line of a role, in the words of the boards; roles the boards do not draw use the catalogue's own. */
export function roleLineOf(
  agent: { roleKey: string; seniority: string; isDevops: boolean },
  role?: { name: string; purpose: string } | undefined,
): RoleLine {
  if (agent.roleKey === 'ceo') return { title: CEO_TITLE, does: CEO_DOES };
  if (agent.isDevops || agent.roleKey === 'devops')
    return { title: 'DevOps', does: `${DEVOPS_DOES} ${DEVOPS_NOTE}` };
  if (agent.roleKey === 'builder' && agent.seniority === 'senior') {
    const l = CREW_ROLE_LINES.builder2;
    return { title: l.title, does: l.does };
  }
  const drawn = (CREW_ROLE_LINES as Record<string, { title: string; does: string } | undefined>)[
    agent.roleKey
  ];
  if (drawn && agent.roleKey !== 'builder2') return { title: drawn.title, does: drawn.does };
  if (role) return { title: role.name, does: firstSentence(role.purpose) };
  return { title: agent.roleKey, does: '' };
}
