import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, type RoomTimelineEvent } from '../../lib/api';
import { CommonsTimeline, TIMELINE_POLL_MS, TimelineBody, mergeEvents } from './Timeline';

const event = (id: string, minute: number, over: Partial<RoomTimelineEvent> = {}): RoomTimelineEvent => ({
  id, at: `2026-11-29T10:${String(minute).padStart(2, '0')}:00.000Z`, kind: 'message', actor: 'agent-a', title: 'agent-a → agent-b: question', detail: `detail ${id}`, state: 'question', refs: { thread_id: 'social:t1' }, ...over });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('merges by id, newest first, and a re-sent event replaces the held one', () => {
  const merged = mergeEvents([event('a', 1), event('b', 2)], [event('c', 3), event('a', 1, { state: 'read' })]);
  expect(merged.map((e) => e.id)).toEqual(['c', 'b', 'a']);
  expect(merged[2].state).toBe('read');
});

it('shows missing detail, state and an unreadable source as missing, not as empty', () => {
  render(<TimelineBody events={[event('run:r1:completed', 5, { kind: 'run', title: 'Run test-gap', detail: null, state: null, actor: null, refs: { run_id: 'r1' } })]} unavailable={['specialist_panels']} onRef={() => undefined} activeRef={null} />);
  expect(screen.getByText('Run · Run test-gap')).toBeTruthy();
  expect(screen.getAllByText('—').length).toBe(2);
  expect(screen.getByRole('status').textContent).toContain('specialist_panels');
});

it('follows along: polls with the newest event as cursor and appends what is new', async () => {
  const get = vi.spyOn(api, 'getRoomTimeline')
    .mockResolvedValueOnce({ events: [event('a', 1)], since: null, latest: event('a', 1).at, unavailable: [] })
    .mockResolvedValue({ events: [event('b', 2)], since: event('a', 1).at, latest: event('b', 2).at, unavailable: [] });
  render(<CommonsTimeline />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByText('detail a')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(TIMELINE_POLL_MS); });
  expect(get).toHaveBeenLastCalledWith({ since: event('a', 1).at, ref: null });
  expect(screen.getByText('detail b')).toBeTruthy();
  expect(screen.getByText('detail a')).toBeTruthy();
});

it('a failing poll keeps what was loaded; following a reference restarts the stream for it', async () => {
  const get = vi.spyOn(api, 'getRoomTimeline')
    .mockResolvedValueOnce({ events: [event('a', 1)], since: null, latest: event('a', 1).at, unavailable: [] })
    .mockRejectedValueOnce(new Error('HTTP 503'))
    .mockResolvedValue({ events: [event('t', 3)], since: null, latest: event('t', 3).at, unavailable: [] });
  render(<CommonsTimeline />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(TIMELINE_POLL_MS); });
  expect(screen.getByRole('alert').textContent).toContain('HTTP 503');
  expect(screen.getByText('detail a')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByTitle('Follow this thread')); await vi.advanceTimersByTimeAsync(0); });
  expect(get).toHaveBeenLastCalledWith({ since: null, ref: 'social:t1' });
  expect(screen.queryByText('detail a')).toBeNull();
  expect(screen.getByText('detail t')).toBeTruthy();
  expect(screen.getByText('show everything')).toBeTruthy();
});
