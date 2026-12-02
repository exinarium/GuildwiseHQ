import type { EventOf } from '@aom/shared';
import { exec } from '../db/sql.ts';
import type { Projector } from '../eventstore/types.ts';

/** "Commit as" of a project (migration 1970). */
export const commitAsProjectors: Record<string, Projector> = {
  ProjectCommitAsSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectCommitAsSet'>).payload;
    await exec(tx, 'UPDATE projects SET commit_as=$2::jsonb WHERE id=$1', [
      p.projectId,
      p.commitAs ? JSON.stringify(p.commitAs) : null,
    ]);
  },
  ProjectSignOffSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectSignOffSet'>).payload;
    await exec(tx, 'UPDATE projects SET sign_off=$2 WHERE id=$1', [p.projectId, p.signOff]);
  },
  ProjectRepoSignOffSet: async (tx, e) => {
    const p = (e.event as EventOf<'ProjectRepoSignOffSet'>).payload;
    await exec(tx, 'UPDATE project_repos SET sign_off=$2 WHERE id=$1 AND project_id=$3', [
      p.repoId,
      p.signOff,
      p.projectId,
    ]);
  },
};
