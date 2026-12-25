import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useDraft } from '../components/chat/useDraft.ts';

const THREAD = 'thread-draft-1';
const KEY = `aom.chatDraft.${THREAD}`;

beforeEach(() => localStorage.clear());

describe('the draft keeps the marks of pasted text', () => {
  it('a pasted text is stored with the draft and still marked after a reload', () => {
    const first = renderHook(() => useDraft(THREAD));
    act(() => first.result.current[2].add('yes, approve'));
    act(() => first.result.current[1]('yes, approve'));
    first.unmount();
    // the page was reloaded: a new hook reads the stored value
    const second = renderHook(() => useDraft(THREAD));
    expect(second.result.current[0]).toBe('yes, approve');
    expect(second.result.current[2].rangesFor('yes, approve')).toEqual([{ start: 0, end: 12 }]);
  });

  it('typed text restored after a reload stays typed', () => {
    const first = renderHook(() => useDraft(THREAD));
    act(() => first.result.current[1]('what is on the board?'));
    first.unmount();
    const second = renderHook(() => useDraft(THREAD));
    expect(second.result.current[0]).toBe('what is on the board?');
    expect(second.result.current[2].rangesFor('what is on the board?')).toEqual([]);
  });

  it('a draft without stored marks (an older value, or one that cannot be read) is sent as pasted in full', () => {
    localStorage.setItem(KEY, 'yes, approve');
    const old = renderHook(() => useDraft(THREAD));
    expect(old.result.current[0]).toBe('yes, approve');
    expect(old.result.current[2].rangesFor('yes, approve')).toEqual([{ start: 0, end: 12 }]);
    old.unmount();
    localStorage.setItem(KEY, '{"v":2,"text":"yes","pastes":[1]}');
    const broken = renderHook(() => useDraft(THREAD));
    expect(broken.result.current[2].rangesFor('yes')).toEqual([{ start: 0, end: 3 }]);
  });

  it('text the app put in the box counts as pasted until the box is emptied', () => {
    const h = renderHook(() => useDraft(THREAD, 'Ask DevOps: approve the release'));
    expect(h.result.current[2].rangesFor('Ask DevOps: approve the release')).toEqual([{ start: 0, end: 31 }]);
    act(() => h.result.current[1](''));
    act(() => h.result.current[1]('my own words'));
    expect(h.result.current[2].rangesFor('my own words')).toEqual([]);
  });

  it('a message put back in the box after a failed send gets its marks back', () => {
    const h = renderHook(() => useDraft(THREAD));
    act(() => h.result.current[2].add('yes, approve'));
    act(() => h.result.current[1]('yes, approve'));
    const snapshot = h.result.current[2].snapshot();
    act(() => h.result.current[1]('')); // sent: the box is empty and the marks are cleared
    expect(h.result.current[2].rangesFor('yes, approve')).toEqual([]);
    act(() => h.result.current[1]('yes, approve'));
    act(() => h.result.current[2].restore(snapshot));
    expect(h.result.current[2].rangesFor('yes, approve')).toEqual([{ start: 0, end: 12 }]);
  });

  it('an empty draft removes the stored value', () => {
    const h = renderHook(() => useDraft(THREAD));
    act(() => h.result.current[1]('hello'));
    expect(localStorage.getItem(KEY)).toContain('hello');
    act(() => h.result.current[1](''));
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});
