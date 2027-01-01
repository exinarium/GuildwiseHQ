import { isPlainMailbox } from '@aom/shared';
import { type FormEvent, useState } from 'react';
import { errorMessage } from '../../api/client.ts';
import { useClearReplyAddress, useReplyAddress, useRequestReplyAddress } from '../../api/queries/orgs.ts';
import { Badge, Button, ErrorBox, Panel, Skeleton, TextInput, useToast } from '../ui.tsx';

/**
 * The organization's reply address: where answers to messages journeys send to people outside go. A new address
 * counts only once the link mailed to it is opened; a journey with a Send a message step cannot go live without one.
 */
export function ReplyAddressCard() {
  const toast = useToast();
  const state = useReplyAddress();
  const request = useRequestReplyAddress();
  const clear = useClearReplyAddress();
  const [address, setAddress] = useState('');
  const [error, setError] = useState<string | undefined>();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const a = address.trim();
    if (!isPlainMailbox(a)) {
      setError('Enter one plain e-mail address, such as jobs@example.com');
      return;
    }
    setError(undefined);
    request.mutate(
      { address: a },
      {
        onSuccess: () => {
          setAddress('');
          toast.success(`A confirmation link was mailed to ${a}.`);
        },
        onError: (err) => setError(errorMessage(err)),
      },
    );
  };

  return (
    <Panel title="Reply address for messages" className="mt-4" data-testid="reply-address-card">
      <p className="text-sm text-muted">
        Messages your journeys send to people outside show your organization's name, and answers go to this
        address. A journey with a Send a message step cannot go live until it is confirmed.
      </p>
      {state.isPending ? (
        <Skeleton className="mt-3 h-6 w-1/2" />
      ) : state.isError ? (
        <ErrorBox error={state.error} onRetry={() => state.refetch()} />
      ) : (
        <div className="mt-3 flex flex-col gap-2 text-sm">
          {state.data.address && state.data.verified ? (
            <div className="flex flex-wrap items-center gap-2" data-testid="reply-address-confirmed">
              <span className="font-medium text-fg">{state.data.address}</span>
              <Badge tone="success">Confirmed</Badge>
            </div>
          ) : (
            <p className="text-fg" data-testid="reply-address-none">
              No confirmed reply address yet.
            </p>
          )}
          {state.data.pending && (
            <div className="flex flex-wrap items-center gap-2" data-testid="reply-address-pending">
              <span className="text-fg">{state.data.pending}</span>
              <Badge tone="warning">Waiting for its link to be opened</Badge>
            </div>
          )}
          {(state.data.address || state.data.pending) && (
            <div>
              <Button
                size="sm"
                variant="danger"
                loading={clear.isPending}
                data-testid="reply-address-remove"
                onClick={() => clear.mutate(undefined, { onError: (err) => toast.error(errorMessage(err)) })}
              >
                Remove
              </Button>
            </div>
          )}
        </div>
      )}
      <form
        onSubmit={submit}
        noValidate
        className="mt-4 flex flex-wrap items-end gap-2"
        aria-label="Reply address"
      >
        <div className="min-w-[14rem] flex-1">
          <TextInput
            label={state.data?.address || state.data?.pending ? 'Use another address' : 'Reply address'}
            type="email"
            autoComplete="email"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            error={error}
            data-testid="reply-address-input"
          />
        </div>
        <Button type="submit" loading={request.isPending} data-testid="reply-address-save">
          Send confirmation link
        </Button>
      </form>
    </Panel>
  );
}
