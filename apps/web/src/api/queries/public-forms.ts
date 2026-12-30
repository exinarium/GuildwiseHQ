import type {
  ClientLinkDto,
  CreateClientLink,
  FormPublicationDto,
  FormStartDto,
  FormStartTargetInput,
  FormSubmissionDto,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post, put } from '../client.ts';

export function usePublication(formId: string | undefined) {
  return useQuery({
    queryKey: ['forms', 'one', formId, 'publication'],
    enabled: !!formId,
    queryFn: () => get<FormPublicationDto>(`/forms/${formId}/publication`),
  });
}

/** Publish / unpublish / reset the public link: one mutation, the answer is the new publication. */
export function usePublicationAction(formId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: 'publish' | 'unpublish' | 'reset') =>
      post<FormPublicationDto>(
        action === 'reset' ? `/forms/${formId}/publication/reset-link` : `/forms/${formId}/${action}`,
      ),
    onSuccess: (p) => {
      qc.setQueryData(['forms', 'one', formId, 'publication'], p);
      void qc.invalidateQueries({ queryKey: ['forms', 'one', formId, 'links'] });
    },
  });
}

export function useClientLinks(formId: string | undefined) {
  return useQuery({
    queryKey: ['forms', 'one', formId, 'links'],
    enabled: !!formId,
    queryFn: async () => (await get<{ links: ClientLinkDto[] }>(`/forms/${formId}/client-links`)).links,
  });
}

export function useCreateClientLink(formId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: Partial<CreateClientLink> & { reference: string }) =>
      post<ClientLinkDto>(`/forms/${formId}/client-links`, v),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['forms', 'one', formId, 'links'] }),
  });
}

export function useRevokeClientLink(formId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (linkId: string) => post<null>(`/forms/${formId}/client-links/${linkId}/revoke`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['forms', 'one', formId, 'links'] }),
  });
}

/** The newest submissions; `submissionId` adds that one too when it is older than the newest page. */
export function useFormSubmissions(formId: string | undefined, submissionId?: string) {
  return useQuery({
    queryKey: ['forms', 'one', formId, 'submissions', ...(submissionId ? [submissionId] : [])],
    enabled: !!formId,
    queryFn: async () =>
      (
        await get<{ submissions: FormSubmissionDto[] }>(
          `/forms/${formId}/submissions${submissionId ? `?submission=${encodeURIComponent(submissionId)}` : ''}`,
        )
      ).submissions,
  });
}

/** "When someone fills in this form": the setting, its setter and the held submissions. */
export function useFormStart(formId: string | undefined) {
  return useQuery({
    queryKey: ['forms', 'one', formId, 'start'],
    enabled: !!formId,
    queryFn: () => get<FormStartDto>(`/forms/${formId}/start-target`),
  });
}

export function useSetFormStart(formId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: FormStartTargetInput) => put<FormStartDto>(`/forms/${formId}/start-target`, v),
    onSuccess: (d) => qc.setQueryData(['forms', 'one', formId, 'start'], d),
  });
}

/** Start the held submissions now, or discard them (the answers stay in your storage). */
export function useHeldFormStarts(formId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: 'start' | 'discard') => post<FormStartDto>(`/forms/${formId}/held-starts/${action}`),
    onSuccess: (d) => {
      qc.setQueryData(['forms', 'one', formId, 'start'], d);
      void qc.invalidateQueries({ queryKey: ['forms', 'one', formId, 'submissions'] });
    },
  });
}
