import {
  effectiveView,
  type MeResponse,
  type OrgMode,
  orgTerms,
  rewordForOrg,
  withCeoName,
} from '@aom/shared';
import { QueryClientContext } from '@tanstack/react-query';
import { useContext, useMemo, useSyncExternalStore } from 'react';
import { meKey } from '../api/queries/auth.ts';

const NONE = () => () => undefined;

/**
 * The words for the member's effective VIEW (their own choice, else the organization default): short labels as keys,
 * sentences through `reword`. It only reads `me` from the query cache (the shell loads it, so it starts no request and
 * needs no provider); before `me` is there, the software words show. `reword` also names the CEO: texts are written with
 * "Ada" and show the name the organization gave its CEO.
 */
export function useOrgTerms() {
  const client = useContext(QueryClientContext);
  const me = useSyncExternalStore(client ? (cb) => client.getQueryCache().subscribe(cb) : NONE, () =>
    client?.getQueryData<MeResponse | null>(meKey),
  );
  const view: OrgMode = effectiveView(me?.activeOrg);
  const ceoName = me?.activeOrg?.ceoName ?? '';
  return useMemo(
    () => ({
      ...orgTerms(view),
      mode: view,
      reword: (s: string) => withCeoName(rewordForOrg(s, view), ceoName),
    }),
    [view, ceoName],
  );
}
export type OrgTermsApi = ReturnType<typeof useOrgTerms>;
