import {
  type CreateDesktopLinkRequest,
  type CreateInstallerRequest,
  type CreateInvitationRequest,
  type DesktopLinkSession,
  DesktopLinkSessionSchema,
  type DesktopReleaseResponse,
  DesktopReleaseResponseSchema,
  type InstallerOs,
  type InstallerSession,
  InstallerSessionSchema,
  type InstallerStatus,
  InstallerStatusSchema,
  type PairingCodeResponse,
  PairingCodeResponseSchema,
  type PatchUserRequest,
  RetirePreviewSchema,
  type RetireWorkstationRequest,
  RetireWorkstationResponseSchema,
  type SetDiskLimitsRequest,
  type SetModelOverrideRequest,
  type SetShiftLimitRequest,
  type SetWorkstationServingResponse,
  SetWorkstationServingResponseSchema,
  UnlinkImpactResponseSchema,
  type UpdateCheckResponse,
  UpdateCheckResponseSchema,
  WorkstationServingResponseSchema,
  WorkstationsResponseSchema,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, patch, post, put } from '../client.ts';

/** Organisation source folder: ask the workstation's runner to set (`path`) or clear (`null`) it; the runner decides. */
export function useSetOrgFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { workstationId: string; orgId: string; path: string | null }) =>
      put(`/workstations/${v.workstationId}/org-folder`, { orgId: v.orgId, path: v.path }),
    onSuccess: () => {
      // The runner answers within a moment: refresh a few times.
      for (const ms of [800, 2000, 5000])
        setTimeout(() => qc.invalidateQueries({ queryKey: ['workstations'] }), ms);
    },
  });
}

/** Agent toolchains: the owner removes one the DevOps engineer registered (the runner reports the new list). */
export function useRemoveToolchain() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { workstationId: string; name: string }) =>
      post(`/workstations/${v.workstationId}/toolchains/remove`, { name: v.name }),
    onSuccess: () => {
      for (const ms of [800, 2000, 5000])
        setTimeout(() => qc.invalidateQueries({ queryKey: ['workstations'] }), ms);
    },
  });
}

/** "Works for" (R9): per workstation of yours, the organizations it may work for and whether it does. */
export function useWorkstationServing(opts: { enabled?: boolean } = {}) {
  return useQuery({
    enabled: opts.enabled ?? true,
    queryKey: ['workstations', 'serving'],
    queryFn: async () => (await get('/workstations/serving', WorkstationServingResponseSchema)).workstations,
  });
}

/**
 * Switch an organization on or off for one of your workstations (off: its agents there need a new home and its run
 * environments there stop; the answer's `stoppedRuns` counts them).
 */
export function useSetWorkstationServing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { workstationId: string; orgId: string; serving: boolean }) =>
      put<SetWorkstationServingResponse>(
        `/workstations/${v.workstationId}/orgs/${v.orgId}`,
        { serving: v.serving },
        SetWorkstationServingResponseSchema,
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workstations'] });
      qc.invalidateQueries({ queryKey: ['agents'] });
      qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

export function useWorkstations(opts: { enabled?: boolean; refetchInterval?: number | false } = {}) {
  return useQuery({
    enabled: opts.enabled ?? true,
    queryKey: ['workstations'],
    queryFn: async () => (await get('/workstations', WorkstationsResponseSchema)).workstations,
    // Repo matching (workstation_repos) is an operational projection that emits no event, so poll lightly.
    refetchInterval: opts.refetchInterval ?? 5000,
  });
}

export function usePairingCode() {
  return useMutation({
    mutationFn: () => post<PairingCodeResponse>('/workstations/pairing-codes', {}, PairingCodeResponseSchema),
  });
}

/** The places (and the environments that use them) that will need another computer when this one is unpaired. */
export function useUnlinkImpact(id: string, enabled = true) {
  return useQuery({
    enabled,
    queryKey: ['workstations', id, 'unlink-impact'],
    queryFn: () => get(`/workstations/${id}/unlink-impact`, UnlinkImpactResponseSchema),
  });
}

export function useUnlinkWorkstation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => post(`/workstations/${id}/unlink`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workstations'] });
      qc.invalidateQueries({ queryKey: ['agents'] });
      // the places that ran on it now say their computer was removed
      for (const key of ['places', 'deploy-setup', 'env-status', 'deploy-targets'])
        qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

export function useRenameWorkstation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; name: string }) => patch(`/workstations/${v.id}`, { name: v.name }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workstations'] }),
  });
}

export function useCreateInstaller() {
  return useMutation({
    mutationFn: (v: CreateInstallerRequest) =>
      post<InstallerSession>('/workstations/installers', v, InstallerSessionSchema),
  });
}

/** A desktop app download: a one-time link token (in the download and app links only, never shown) and a code. */
export function useCreateDesktopLink() {
  return useMutation({
    mutationFn: (v: CreateDesktopLinkRequest) =>
      post<DesktopLinkSession>('/workstations/desktop-links', v, DesktopLinkSessionSchema),
  });
}

/** Whether this server offers the desktop app for a system (no release: the page shows the terminal installer only). */
export function useDesktopRelease(
  os: InstallerOs,
  pick: { arch?: 'x64' | 'arm64'; pkg?: 'deb' | 'rpm' } = {},
) {
  const q = new URLSearchParams();
  if (pick.arch) q.set('arch', pick.arch);
  if (pick.pkg) q.set('pkg', pick.pkg);
  const query = q.toString();
  return useQuery({
    queryKey: ['desktop-release', os, pick.arch ?? null, pick.pkg ?? null],
    queryFn: () =>
      get<DesktopReleaseResponse>(
        `/desktop/release/${os}${query ? `?${query}` : ''}`,
        DesktopReleaseResponseSchema,
      ),
    staleTime: 5 * 60_000,
  });
}

/** Follows one wizard session until it is done, expired or (desktop) its workstation is connected. */
export function useInstallerStatus(id: string | undefined) {
  return useQuery({
    queryKey: ['installer', id],
    enabled: !!id,
    queryFn: () => get<InstallerStatus>(`/workstations/installers/${id}`, InstallerStatusSchema),
    refetchInterval: (q) => {
      const d = q.state.data;
      return d?.state === 'done' || d?.state === 'expired' || d?.workstationConnected ? false : 1500;
    },
  });
}

/** The owner sets how many shifts a workstation runs at once: a number, "unlimited", or null for the runner's own value. */
export function useSetShiftLimit(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (limit: SetShiftLimitRequest['limit']) => put(`/workstations/${id}/shift-limit`, { limit }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workstations'] }),
  });
}

/** The low-disk limits of the workstation in GB (null: not chosen). */
export function useSetDiskLimits(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SetDiskLimitsRequest) => put(`/workstations/${id}/disk-limits`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['workstations'] }),
  });
}

/** Run every agent of the workstation on one backend and model, or turn that off (null). Agents are never changed. */
export function useSetModelOverride(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SetModelOverrideRequest) => put(`/workstations/${id}/model-override`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workstations'] });
      qc.invalidateQueries({ queryKey: ['agents'] });
    },
  });
}

/** "Check for updates": the runner runs its updater's check now. The answer arrives on the workstation (`updateCheck`). */
export function useCheckForUpdates(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      post<UpdateCheckResponse>(`/workstations/${id}/update-check`, {}, UpdateCheckResponseSchema),
    onSuccess: () => {
      // The runner answers within seconds (a download takes longer; the list polls anyway).
      for (const ms of [0, 1500, 4000])
        setTimeout(() => qc.invalidateQueries({ queryKey: ['workstations'] }), ms);
    },
  });
}

/** What retiring a workstation would do (its agents, who is working, the cards that restart); only while the dialog is open. */
export function useRetirePreview(id: string | undefined) {
  return useQuery({
    queryKey: ['retire-preview', id],
    queryFn: () => get(`/workstations/${id}/retire-preview`, RetirePreviewSchema),
    enabled: !!id,
    // a refusal ("these agents are working") must be re-checkable, never served from a stale cache
    staleTime: 0,
    gcTime: 0,
  });
}

/** Retires a workstation and hands its agents over (move them, or mark them as needing a new home). */
export function useRetireWorkstation(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: RetireWorkstationRequest) =>
      post(`/workstations/${id}/retire`, b, RetireWorkstationResponseSchema),
    onSuccess: () => {
      for (const k of [
        'workstations',
        'agents',
        'hr',
        'agent-homes',
        'move-targets',
        'retire-preview',
        'org-chart',
      ])
        qc.invalidateQueries({ queryKey: [k] });
    },
  });
}
