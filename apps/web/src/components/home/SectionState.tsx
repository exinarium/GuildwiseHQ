import { Component, type ReactNode } from 'react';
import { Button } from '../ui/Button.tsx';
import { Callout } from '../ui/Callout.tsx';
import { Skeleton } from '../ui/Skeleton.tsx';
import { HOME_WORDS } from './words.ts';

/** A section's waiting state: `rows` grey bars in the section's shape. */
export function SectionLoading({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div role="status" aria-label={`Loading ${label}`} className="space-y-2">
      {Array.from({ length: rows }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholder rows
        <Skeleton key={i} className="h-10 w-full" />
      ))}
    </div>
  );
}

/** A section's failed state: the rest of Home keeps working; `Try again` refetches only this section. */
export function SectionFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <Callout
      tone="danger"
      role="alert"
      actions={
        <Button size="sm" onClick={onRetry}>
          {HOME_WORDS.tryAgain}
        </Button>
      }
    >
      {HOME_WORDS.failed(what)}
    </Callout>
  );
}

/** Keeps a render error inside one section of Home. */
export class SectionBoundary extends Component<{ what: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (this.state.failed)
      return <SectionFailed what={this.props.what} onRetry={() => this.setState({ failed: false })} />;
    return this.props.children;
  }
}
