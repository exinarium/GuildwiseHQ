import type { ReactNode } from 'react';
import type { ChipTone } from './where-model.ts';

const TONE: Record<ChipTone, string> = {
  green: 'bg-success-soft text-success-text',
  amber: 'bg-warning-soft text-warning-text',
  red: 'bg-danger-soft text-danger-text',
  neutral: 'bg-sunken text-muted',
};

/** A small status chip of the project page (Ready, Later, Installed, ...). */
export function ToneChip({ tone, children }: { tone: ChipTone; children: ReactNode }) {
  return (
    <span
      data-tone={tone}
      className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium ${TONE[tone]}`}
    >
      {children}
    </span>
  );
}
