import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, type RoomTimeline, type RoomTimelineEvent } from '../../lib/api';

/**
 * Commons "Timeline" tab: what the agents said and what became of it, in one stream that follows along. Read-only.
 * It polls the room timeline every few seconds with the newest event it holds as cursor and merges by event id.
 */
export const TIMELINE_POLL_MS = 5_000;
const KEEP = 500;
const LABEL: Record<RoomTimelineEvent['kind'], string> = { message: 'Message', signal_card: 'Signal', grounding: 'Grounding', proposal: 'Proposal', panel: 'Panel', goal: 'Goal', run: 'Run' };
const time = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '—' : d.toISOString().slice(0, 19).replace('T', ' '); };

/** Newest first, one row per event id; a later poll replaces an event it returns again. */
export function mergeEvents(held: RoomTimelineEvent[], incoming: RoomTimelineEvent[]): RoomTimelineEvent[] {
  const byId = new Map([...held, ...incoming].map((e) => [e.id, e]));
  return [...byId.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id))).slice(0, KEEP);
}

export function TimelineBody({ events, unavailable, onRef, activeRef, window }: { events: RoomTimelineEvent[]; unavailable: string[]; onRef: (ref: string | null) => void; activeRef: string | null; window: number | null }) {
  return (
    <div className="space-y-3 p-8">
      {activeRef && <p className="text-sm text-foreground-secondary">Following <code>{activeRef}</code> · <button type="button" className="text-accent hover:underline" onClick={() => onRef(null)}>show everything</button></p>}
      {unavailable.length > 0 && <p role="status" className="text-sm text-status-warning">Not readable, so missing here (not empty): {unavailable.join(', ')}</p>}
      {events.length === 0 && <p className="text-sm text-foreground-secondary">No events{activeRef ? ' for this reference' : ''} among the newest {window ?? '—'} records per source. Older records are not searched.</p>}
      <ol className="space-y-2">
        {events.map((e) => (
          <li key={e.id} className="rounded-lg border border-border bg-background-secondary p-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4">
              <span className="font-semibold text-foreground">{LABEL[e.kind]} · {e.title}</span>
              <time dateTime={e.at} className="tabular-nums text-xs text-foreground-secondary">{time(e.at)} UTC</time>
            </div>
            <p className="text-foreground">{e.detail ?? '—'}</p>
            <p className="text-xs text-foreground-secondary">
              {e.state ?? '—'}{e.actor ? ` · ${e.actor}` : ''}
              {Object.entries(e.refs).filter(([key]) => key !== 'topic_ref').map(([key, value]) => (
                <button key={key} type="button" className="ml-3 text-accent hover:underline" onClick={() => onRef(value)} title={`Follow this ${key.replace('_id', '')}`}>{key.replace('_id', '')} {value.slice(0, 12)}</button>
              ))}
            </p>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function CommonsTimeline() {
  const [events, setEvents] = useState<RoomTimelineEvent[]>([]);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const ref = params.get('ref') || null;
  const followRef = (value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set('ref', value);
    else next.delete('ref');
    setParams(next);
  };
  const [window, setWindow] = useState<number | null>(null);
  const latest = useRef<string | null>(null);
  const scope = useRef(0);
  const busy = useRef(false);

  const poll = useCallback(async (mine: number, activeRef: string | null) => {
    // one call at a time, and none while nobody is looking: a slow server is not asked again before it answered
    if (busy.current || (typeof document !== 'undefined' && document.hidden)) return;
    busy.current = true;
    try {
      const t: RoomTimeline = await api.getRoomTimeline({ since: latest.current, ref: activeRef });
      if (mine !== scope.current) return; // the reference changed while this call was out
      if (t.latest && (!latest.current || t.latest > latest.current)) latest.current = t.latest;
      setUnavailable(t.unavailable); setWindow(t.window);
      setEvents((held) => mergeEvents(held, t.events));
      setError(null);
    } catch (err) { if (mine === scope.current) setError(err instanceof Error ? err.message : String(err)); } finally { if (mine === scope.current) busy.current = false; }
  }, []);

  useEffect(() => {
    const mine = ++scope.current;
    latest.current = null; busy.current = false; setEvents([]); setUnavailable([]); setError(null);
    void poll(mine, ref);
    const timer = setInterval(() => void poll(mine, ref), TIMELINE_POLL_MS);
    return () => clearInterval(timer);
  }, [poll, ref]);

  return (
    <>
      {error && <p role="alert" className="px-8 pt-8 text-sm text-status-error">Timeline unavailable: {error} (showing what was loaded)</p>}
      <TimelineBody events={events} unavailable={unavailable} onRef={followRef} activeRef={ref} window={window} />
    </>
  );
}
