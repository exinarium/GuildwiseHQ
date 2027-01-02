/** Bring in existing code: ask a computer to read a repository, and the clones it has. No sign-in is ever sent. */
import {
  type RepoInspectionCreate,
  type RepoInspectionDto,
  RepoInspectionDtoSchema,
  type WorkstationRepoDto,
  WorkstationRepoDtoSchema,
} from '@aom/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { get, post } from '../client.ts';

export const useStartInspection = () =>
  useMutation({
    mutationFn: (v: RepoInspectionCreate) =>
      post<RepoInspectionDto>('/repo-inspections', v, RepoInspectionDtoSchema),
  });

/** The inspection, polled every 2 s until the computer has answered. */
export function useInspection(id: string | undefined) {
  return useQuery({
    queryKey: ['repo-inspection', id],
    enabled: !!id,
    queryFn: () => get<RepoInspectionDto>(`/repo-inspections/${id}`, RepoInspectionDtoSchema),
    refetchInterval: (q) => (q.state.data?.state === 'pending' ? 2000 : false),
  });
}

export const useWorkstationRepos = () =>
  useQuery({
    queryKey: ['workstation-repos'],
    queryFn: () => get<WorkstationRepoDto[]>('/workstation-repos', z.array(WorkstationRepoDtoSchema)),
  });
