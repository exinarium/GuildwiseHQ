import { MailCheck } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useConfirmReplyAddress } from '../api/queries/orgs.ts';
import { AuthFrame } from '../components/auth/AuthFrame.tsx';
import { Button, ButtonLink, EmptyState } from '../components/ui.tsx';
import { usePageTitle } from '../lib/usePageTitle.ts';

/**
 * `/confirm-reply-address?token=`: the link mailed to a new reply address of the organization. It confirms only when
 * the person presses the button (a mail scanner that opens the link confirms nothing). Every refusal reads the same.
 */
export function ConfirmReplyAddress() {
  usePageTitle('Confirm the reply address');
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const confirm = useConfirmReplyAddress();

  if (!token || confirm.isError)
    return (
      <AuthFrame>
        <EmptyState
          bare
          icon={MailCheck}
          tone="warning"
          title="This link is no longer valid"
          description="It may have expired, been replaced by a newer address or be incomplete. Ask for a new link in the organization settings."
        />
      </AuthFrame>
    );

  if (confirm.isSuccess)
    return (
      <AuthFrame>
        <EmptyState
          bare
          icon={MailCheck}
          tone="success"
          title="The reply address is confirmed"
          description="Answers to messages your journeys send to people outside now go to this address."
          action={
            <ButtonLink to="/settings/org" variant="secondary">
              Open the organization settings
            </ButtonLink>
          }
        />
      </AuthFrame>
    );

  return (
    <AuthFrame>
      <div className="mb-7" data-testid="confirm-reply-address">
        <h1 className="text-3xl font-semibold tracking-tight text-fg">Confirm the reply address</h1>
        <p className="mt-1.5 text-base text-muted">
          Answers to messages your organization's journeys send to people outside will go to this mailbox.
        </p>
      </div>
      <Button
        loading={confirm.isPending}
        data-testid="confirm-reply-address-button"
        onClick={() => confirm.mutate({ token })}
      >
        Confirm this address
      </Button>
    </AuthFrame>
  );
}
