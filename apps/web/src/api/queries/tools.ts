import { type ToolPolicy, type ToolsOverview, ToolsOverviewSchema } from '@aom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { get, put } from '../client.ts';

export const toolsKey = ['tools'] as const;

/** Settings > Tools: the policy, what is installed on each computer and the requests waiting on the Desk. */
export function useTools() {
  return useQuery({
    queryKey: toolsKey,
    queryFn: () => get<ToolsOverview>('/tools', ToolsOverviewSchema),
    // Installs finish on the computers and do not emit domain events: poll lightly.
    refetchInterval: 5000,
  });
}

export function useSetToolPolicy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (policy: ToolPolicy) => put<ToolsOverview>('/tools/policy', { policy }, ToolsOverviewSchema),
    onSuccess: (data) => qc.setQueryData(toolsKey, data),
  });
}
