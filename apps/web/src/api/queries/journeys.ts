import type {
  JourneyDefinition,
  JourneyInstanceStatus,
  JourneyIssue,
  JourneyRecordDto,
  JourneyTemplate,
  JourneyValidation,
  SubmissionOpeningDto,
  SubmissionViewDto,
} from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, patch, post, put, qs } from '../client.ts';

export interface JourneyListItem {
  id: string;
  projectId: string;
  name: string;
  recordType: 'client' | 'matter' | 'deal';
  version: number;
  stepCount: number;
  running: number;
  updatedAt: string | null;
}
export interface JourneyView {
  id: string;
  projectId: string;
  status: 'active' | 'archived';
  version: number;
  currentVersion: number;
  canEdit: boolean;
  definition: JourneyDefinition;
  validation: JourneyValidation;
  /** Forms whose public link starts this journey; absent from an older server. */
  startedByForms?: Array<{ formId: string; title: string }>;
  /** The journey needs the virus check but a storage of its forms has it off; absent from an older server. */
  warnings?: JourneyWarning[];
}
export interface JourneyWarning {
  code: 'upload_scan_off';
  formId: string;
  connectionId: string;
}
export interface InstanceListItem {
  id: string;
  projectId: string;
  journeyId: string;
  journeyName: string;
  recordId: string;
  recordName: string;
  recordType: string;
  status: JourneyInstanceStatus;
  stepId: string;
  stepLabel: string;
  startedAt: string | null;
  updatedAt: string | null;
  endedAt: string | null;
}
export interface InstanceView {
  id: string;
  projectId: string;
  journeyId: string;
  journeyName: string;
  journeyVersion: number;
  status: JourneyInstanceStatus;
  currentVisit: number;
  currentStepId: string;
  startedAt: string | null;
  updatedAt: string | null;
  endedAt: string | null;
  definition: JourneyDefinition;
  record: JourneyRecordDto;
  history: Array<{
    visit: number;
    stepId: string;
    stepLabel: string;
    handoffId: string | null;
    status: string;
    cardId: string | null;
    cardRef: string | null;
    playbookThreadId: string | null;
    enteredAt: string | null;
    startedAt: string | null;
    endedAt: string | null;
    /** The outcome the step ended with (`failed`, `approved`, ...); absent from an older server. */
    outcome?: string | null;
    /** The step failed (a 'Review on GitHub' step that could not run or post). */
    failed?: boolean;
    /** Why it failed, redacted by the server; null when no reason was stored (a step that failed before it was). */
    failureReason?: string | null;
    /** The message of a Send a message step: what became of it, the address masked; absent from an older server. */
    message?: InstanceMessage | null;
  }>;
  /** The journey needs the virus check but a storage of its forms has it off; absent from an older server. */
  warnings?: JourneyWarning[];
}
export interface InstanceMessage {
  mode: 'review' | 'automatic';
  /** review, queued, held, sending, sent, refused, failed, stopped or unknown. */
  status: string;
  holdReason: string | null;
  failReason: string | null;
  maskedTo: string | null;
  smtpCode: number | null;
  smtpStatus: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  stoppedBy: string | null;
  at: string | null;
}
export type { JourneyIssue };

export const useJourneys = (projectId?: string) =>
  useQuery({
    queryKey: ['journeys', projectId ?? null],
    queryFn: async () => (await get<{ items: JourneyListItem[] }>(`/journeys${qs({ projectId })}`)).items,
  });

export const useJourneyTemplates = () =>
  useQuery({
    queryKey: ['journey-templates'],
    staleTime: 300_000,
    queryFn: async () => (await get<{ items: JourneyTemplate[] }>('/journey-templates')).items,
  });

export const useJourney = (id: string | undefined) =>
  useQuery({
    enabled: !!id,
    queryKey: ['journey', id],
    queryFn: () => get<JourneyView>(`/journeys/${id}`),
  });

export function useCreateJourney() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { projectId: string; templateId?: string; definition?: JourneyDefinition }) =>
      post<{ id: string; version: number; validation: JourneyValidation }>('/journeys', v),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['journeys'] }),
  });
}

export function useSaveJourney(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { definition: JourneyDefinition; baseVersion: number }) =>
      put<{ id: string; version: number; validation: JourneyValidation }>(`/journeys/${id}`, v),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['journey', id] });
      void qc.invalidateQueries({ queryKey: ['journeys'] });
    },
  });
}

export const useJourneyInstances = (f: {
  projectId?: string;
  journeyId?: string;
  status?: string;
  stepId?: string;
}) =>
  useQuery({
    queryKey: ['journey-instances', f],
    refetchInterval: 10_000,
    queryFn: async () => (await get<{ items: InstanceListItem[] }>(`/journey-instances${qs(f)}`)).items,
  });

export const useJourneyInstance = (id: string | undefined) =>
  useQuery({
    enabled: !!id,
    queryKey: ['journey-instance', id],
    refetchInterval: (q) => {
      const s = q.state.data?.status;
      return s === 'completed' || s === 'cancelled' ? false : 5_000;
    },
    queryFn: () => get<InstanceView>(`/journey-instances/${id}`),
  });

function useInstanceMutation<V, R = unknown>(id: string, fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['journey-instance', id] });
      void qc.invalidateQueries({ queryKey: ['journey-instances'] });
    },
  });
}

export function useStartJourneyInstance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      journeyId: string;
      record: { recordId: string } | { type: string; displayName: string; externalId?: string };
    }) => post<{ id: string; recordId: string }>('/journey-instances', v),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['journey-instances'] }),
  });
}

/** Renames the record of an instance (`id` is the instance, so its page refreshes). */
export const useRenameJourneyRecord = (id: string, recordId: string) =>
  useInstanceMutation(id, (v: { displayName: string }) =>
    patch<JourneyRecordDto>(`/journey-records/${recordId}`, v),
  );
export const useContinueJourneyStep = (id: string) =>
  useInstanceMutation(id, (v: { visit: number }) => post(`/journey-instances/${id}/continue`, v));
export const useCancelJourneyInstance = (id: string) =>
  useInstanceMutation(id, () => post(`/journey-instances/${id}/cancel`));
export const useRunJourneyPlaybook = (id: string) =>
  useInstanceMutation(id, (v: { visit: number; workstationId?: string }) =>
    post<{ threadId: string; path: string }>(`/journey-instances/${id}/playbook`, v),
  );

// ---------------------------------------------------------------------------- waits, gates, calls and hooks

export interface InstanceWait {
  id: string;
  visit: number;
  stepId: string;
  kind: string;
  status: string;
  startedAt: string | null;
  deadlineAt: string | null;
  nextFireAt: string | null;
  remindersSent: number;
  remindersMax: number | null;
  linkUrl: string | null;
  linkExpiresAt: string | null;
  fellBack: boolean;
  /** A form wait the submission that started the run already filled: no link, deadline or reminders. */
  filledAtStart?: boolean;
  resolution: string | null;
  resolvedAt: string | null;
  events: Array<{ at: string; type: string; text: string }>;
  /** The client tried the form while the firm's runner was offline (a sub-state of this form wait). */
  offline: null | {
    requestId: string;
    status: string;
    since: string;
    linkSentAt: string | null;
    linkExpiresAt: string | null;
  };
  /** An open gate of a form-started run whose submission this viewer may read (its approver or a project owner). */
  submissionReadable?: boolean;
}
export interface InstanceCall {
  id: string;
  visit: number;
  stepId: string;
  status: string;
  attempts: number;
  nextAttemptAt: string | null;
  lastHttpStatus: number | null;
  lastError: string | null;
  finishedAt: string | null;
}

export const useInstanceWaits = (id: string | undefined, active = true) =>
  useQuery({
    enabled: !!id,
    queryKey: ['journey-instance', id, 'waits'],
    refetchInterval: active ? 5_000 : false,
    queryFn: () => get<{ waits: InstanceWait[]; calls: InstanceCall[] }>(`/journey-instances/${id}/waits`),
  });

function useWaitMutation<V>(fn: (v: V) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['journey-instance'] });
      void qc.invalidateQueries({ queryKey: ['journey-instances'] });
      void qc.invalidateQueries({ queryKey: ['desk'] });
    },
  });
}
export const useWaitAction = () =>
  useWaitMutation(
    (v: {
      waitId: string;
      action: 'continue' | 'cancel' | 'resend-link' | 'extend' | 'goto';
      body?: Record<string, unknown>;
    }) => post(`/journey-waits/${v.waitId}/${v.action}`, v.body ?? {}),
  );
export const useDecideGate = () =>
  useWaitMutation((v: { waitId: string; decision: 'approved' | 'rejected'; note?: string }) =>
    post(`/journey-gates/${v.waitId}/decide`, { decision: v.decision, ...(v.note ? { note: v.note } : {}) }),
  );

export interface HookTriggerItem {
  id: string;
  name: string;
  purpose: 'start' | 'resume';
  scheme: string;
  mapping: { externalId: string; displayName?: string };
  onNoMatch: string;
  enabled: boolean;
  createdAt: string;
  recentCalls: Array<{ at: string; status: string; outcome: string | null; sizeBytes: number | null }>;
}
export const useJourneyHooks = (journeyId: string | undefined) =>
  useQuery({
    enabled: !!journeyId,
    queryKey: ['journey-hooks', journeyId],
    queryFn: () => get<HookTriggerItem[]>(`/journeys/${journeyId}/hooks`),
  });
export function useCreateJourneyHook(journeyId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      name: string;
      purpose: 'start' | 'resume';
      mapping: { externalId: string; displayName?: string };
    }) => post<{ id: string; url: string; secret: string }>(`/journeys/${journeyId}/hooks`, v),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['journey-hooks', journeyId] }),
  });
}
export function useRotateJourneyHook(journeyId: string) {
  return useMutation({
    mutationFn: (hookId: string) =>
      post<{ id: string; url: string; secret: string }>(`/journeys/${journeyId}/hooks/${hookId}/rotate`, {}),
  });
}

/**
 * The form submission that started a run, at its gate. Each fetch is a history entry, so it is fetched once per view:
 * no refetch on focus, never stale, no retry of a refusal.
 */
export const useGateSubmission = (waitId: string | undefined) =>
  useQuery({
    queryKey: ['gate-submission', waitId],
    queryFn: () => get<SubmissionViewDto>(`/journey-gates/${waitId}/submission`),
    enabled: !!waitId,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    retry: false,
  });

/** The address of one file of that submission: shown in the page (`view`) or saved (`download`). */
export const gateSubmissionFileUrl = (waitId: string, fileId: string, mode: 'view' | 'download') =>
  `/api/journey-gates/${encodeURIComponent(waitId)}/submission/files/${encodeURIComponent(fileId)}?mode=${mode}`;

/** Who opened the submission of a run (project owners). */
export const useSubmissionOpenings = (instanceId: string | undefined, enabled = true) =>
  useQuery({
    queryKey: ['submission-openings', instanceId],
    queryFn: () =>
      get<{ openings: SubmissionOpeningDto[] }>(`/journey-instances/${instanceId}/submission-openings`),
    enabled: !!instanceId && enabled,
    retry: false,
  });

// ---------------------------------------------------------------------------- Send a message steps

/** A message of a Send a message step as its reviewer sees it; the preview is rendered on request by the server. */
export interface JourneyMessageView {
  id: string;
  status: string;
  mode: 'review' | 'automatic';
  stepId: string;
  stepLabel?: string;
  maskedTo: string | null;
  approvedBy: string | null;
  result: { smtpCode: number; smtpStatus: string | null } | null;
  canDecide?: boolean;
  /** Why the message cannot be sent (the run's address is gone, ...). */
  problem?: string;
  preview?: {
    fromName: string;
    replyTo: string;
    subject: string;
    text: string;
    /** The step's one fixed https link, with the label the mail shows next to it. */
    link: { url: string; label: string } | null;
    contentHash: string;
  } | null;
}

const messageKey = (id: string) => ['journey-message', id] as const;

export const useJourneyMessage = (id: string | undefined) =>
  useQuery({
    enabled: !!id,
    queryKey: messageKey(id ?? ''),
    // the preview holds answers of the person outside: never keep it after the item is closed
    gcTime: 0,
    queryFn: () => get<JourneyMessageView>(`/journey-messages/${id}`),
  });

function useMessageAction<V>(id: string, fn: (v: V) => Promise<JourneyMessageView>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: messageKey(id) });
      void qc.invalidateQueries({ queryKey: ['desk'] });
    },
  });
}

/** Sends the message the person read: the content hash makes the server refuse a message that changed since. */
export const useSendJourneyMessage = (id: string) =>
  useMessageAction(id, (v: { contentHash: string }) =>
    post<JourneyMessageView>(`/journey-messages/${id}/send`, v),
  );
export const useStopJourneyMessage = (id: string) =>
  useMessageAction(id, () => post<JourneyMessageView>(`/journey-messages/${id}/stop`, {}));
