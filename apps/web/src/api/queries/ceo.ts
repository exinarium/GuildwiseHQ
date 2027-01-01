import type {
  CeoActionsResponse,
  CeoMemoryDtoApi,
  CeoPolicy,
  CeoPolicyDto,
  CeoSettings,
  CeoSettingsDto,
  CeoStatusDto,
  CeoTaskDtoApi,
  ChooseFirstInvolvementRequest,
  ChooseFirstInvolvementResponse,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, del, get, patch, post, put, qs } from '../client.ts';

import { meKey } from './auth.ts';
import { setupKey } from './setup.ts';

export const ceoKey = ['ceo'] as const;

/** `GET /api/ceo/status` (Admin or Owner: fetch it only for them). A long staleTime: mutations refetch it. */
export function useCeoStatus(enabled = true) {
  return useQuery({
    queryKey: [...ceoKey, 'status'],
    enabled,
    staleTime: 60_000,
    queryFn: () => get<CeoStatusDto>('/ceo/status'),
  });
}

export function useCeoSettings(enabled = true) {
  return useQuery({
    queryKey: [...ceoKey, 'settings'],
    enabled,
    queryFn: () => get<CeoSettingsDto>('/ceo/settings'),
  });
}

export function useCeoPolicy(enabled = true) {
  return useQuery({
    queryKey: [...ceoKey, 'policy'],
    enabled,
    queryFn: () => get<CeoPolicyDto>('/ceo/policy'),
  });
}

export interface CeoActionFilters {
  class?: string;
  mode?: string;
  subject?: string;
  from?: string;
  to?: string;
}

export function useCeoActions(filters: CeoActionFilters, before?: string) {
  return useQuery({
    queryKey: [...ceoKey, 'actions', filters, before ?? null],
    queryFn: () => get<CeoActionsResponse>(`/ceo/actions${qs({ ...filters, before, limit: 50 })}`),
  });
}

export const ceoActionsCsvUrl = (filters: CeoActionFilters): string =>
  `/api/ceo/actions/export.csv${qs({ ...filters })}`;

export function useCeoMemories(enabled = true) {
  return useQuery({
    queryKey: [...ceoKey, 'memories'],
    enabled,
    queryFn: () => get<{ memories: CeoMemoryDtoApi[]; canView: boolean }>('/ceo/memories'),
  });
}

export function useCeoTasks(enabled = true) {
  return useQuery({
    queryKey: [...ceoKey, 'tasks'],
    enabled,
    queryFn: () => get<{ tasks: CeoTaskDtoApi[] }>('/ceo/tasks'),
  });
}

function useCeoMutation<V, R>(fn: (v: V) => Promise<R>, extra: string[] = []) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ceoKey });
      // The CEO's name is shown in texts everywhere and comes with `me`: a rename shows at once.
      void qc.invalidateQueries({ queryKey: meKey });
      for (const key of extra) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

export const usePauseCeo = () =>
  useCeoMutation((v: { reason?: string }) => post('/ceo/pause', v), ['org-chart']);
/** The owner gives the CEO another name; `me` is refreshed by `useCeoMutation`, so every place that shows it follows at once. */
export const useRenameCeo = () =>
  useCeoMutation((v: { name: string }) => put<{ name: string }>('/ceo/name', v), ['hr', 'org-chart']);
export const useResumeCeo = () => useCeoMutation(() => post('/ceo/resume', {}), ['org-chart']);
export const useMoveCeo = () =>
  useCeoMutation((v: { workstationId: string; acknowledgeUnsandboxed?: boolean }) =>
    post('/ceo/workstation', v),
  );
export const useSaveCeoSettings = () =>
  useCeoMutation((b: Partial<CeoSettings>) => put<CeoSettingsDto>('/ceo/settings', b));
export const useSaveCeoPolicy = () =>
  useCeoMutation((b: { policy: CeoPolicy; confirmDelegation?: boolean; note?: string }) =>
    put<CeoPolicyDto>('/ceo/policy', b),
  );
/** The Owner's first answer in setup; the hub follows because the setup checklist is refreshed. */
export const useChooseFirstInvolvement = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: ChooseFirstInvolvementRequest) =>
      post<ChooseFirstInvolvementResponse>('/ceo/involvement/first', b),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ceoKey });
      void qc.invalidateQueries({ queryKey: setupKey });
    },
  });
};
export const useResetCeoPolicy = () =>
  useCeoMutation(() => post<CeoPolicyDto>('/ceo/policy/reset', { confirmDelegation: true }));

/** Undo an action of the CEO; refreshes the desk too (and the backlog: an undone drop reopens an item). */
export const useUndoCeoAction = () =>
  useCeoMutation(
    (id: string) =>
      post<{ kind: 'inverse' | 'compensating'; message: string }>(`/ceo/actions/${id}/undo`, {}),
    ['desk', 'board', 'card', 'agents', 'backlog'],
  );

export const useAddCeoMemory = () =>
  useCeoMutation((b: { text: string; scope: string }) => post<CeoMemoryDtoApi>('/ceo/memories', b));
export const usePatchCeoMemory = () =>
  useCeoMutation((v: { id: string; text?: string; scope?: string; confirm?: boolean }) => {
    const { id, ...body } = v;
    return patch<CeoMemoryDtoApi>(`/ceo/memories/${id}`, body);
  });
export const useConfirmCeoMemory = () =>
  useCeoMutation((id: string) => post<CeoMemoryDtoApi>(`/ceo/memories/${id}/confirm`, {}));
export const useRetireCeoMemory = () =>
  useCeoMutation((id: string) => post<CeoMemoryDtoApi>(`/ceo/memories/${id}/retire`, {}));
export const useForgetCeoMemory = () => useCeoMutation((id: string) => del(`/ceo/memories/${id}`));

export const useCreateCeoTask = () =>
  useCeoMutation((b: { title: string; request?: string }) => post<CeoTaskDtoApi>('/ceo/tasks', b));
export const usePatchCeoTask = () =>
  useCeoMutation((v: { id: string; status?: string; note?: string }) => {
    const { id, ...body } = v;
    return patch<CeoTaskDtoApi>(`/ceo/tasks/${id}`, body);
  });

/** Opens the Owner's standing chat with the CEO. */
export const useCeoChat = () =>
  useMutation({ mutationFn: () => post<{ threadId: string }>('/ceo/chat', {}) });

/**
 * "Clear" / "New chat": the CEO's standing chat is archived (it stays under Earlier) and a fresh one starts. 409
 * `turn_in_flight` while the CEO is still answering (see `isTurnInFlight`).
 */
export const useNewCeoChat = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => post<{ threadId: string }>('/ceo/chat/new', {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['chats'] }),
  });
};

/** The server refused a new CEO chat because a turn is running or queued. */
export const isTurnInFlight = (e: unknown): boolean => e instanceof ApiError && e.code === 'turn_in_flight';

/** The notice for a 409 `turn_in_flight`, naming the CEO by its name. */
export const turnInFlightText = (ceoName: string): string =>
  `${ceoName} is still answering. Wait for the reply, or press Stop, then try again.`;

/**
 * "New chat" from the plus button or the page. The server returns the standing chat itself while it is still empty (no
 * thread piles up on every tap), else starts a fresh one (which archives the old one).
 */
export const useStartCeoChat = useNewCeoChat;
