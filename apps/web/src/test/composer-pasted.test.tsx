import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Composer, pastedRangesOf } from '../components/chat/Composer.tsx';

describe('pasted text in the chat box', () => {
  it('marks every place a pasted text stands in the body', () => {
    const body = 'yes, approve. Also: yes, approve';
    expect(pastedRangesOf(body, ['yes, approve'])).toEqual([
      { start: 0, end: 12 },
      { start: 20, end: 32 },
    ]);
  });

  it('a pasted text that was deleted marks nothing; blank pastes are ignored', () => {
    expect(pastedRangesOf('my own words', ['the owner says yes', '  '])).toEqual([]);
  });

  it('the composer reports the pasted text', () => {
    const onPaste = vi.fn();
    render(
      <Composer
        value=""
        onChange={() => undefined}
        onSend={() => undefined}
        onStop={() => undefined}
        busy={false}
        onPaste={onPaste}
      />,
    );
    fireEvent.paste(screen.getByLabelText('Message'), {
      clipboardData: { getData: () => 'yes, approve' },
    });
    expect(onPaste).toHaveBeenCalledWith('yes, approve');
  });
});
