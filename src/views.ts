import { P, type Decision, type RunEvent } from './state.ts';
import { byOrder, isOpen, readTopics } from './topics.ts';
import { loadPipeline, toEur } from './config.ts';
import type { Store } from './util/store.ts';
import { isPaused, listDecisions } from './records.ts';
import { lisbonDate, mondayOf } from './util/time.ts';

/** Read-only views over data/, used by the secretary's tools, `radar status` and the weekly digest. */

type Step = Extract<RunEvent, { type: 'step' }>;

export function runIds(store: Store): string[] {
  return store
    .list('runs')
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => f.replace(/\.jsonl$/, ''))
    .sort();
}

export const runEvents = (store: Store, run: string) => store.readJsonl<RunEvent>(P.run(run));

const rate = () => ({ eur_per_usd: loadPipeline().eur_per_usd });

export function costs(store: Store, opts: { includeDryRun?: boolean } = {}) {
  const r = rate();
  const perRun = runIds(store).map((run) => {
    const steps = runEvents(store, run).filter((e): e is Step => e.type === 'step' && (opts.includeDryRun || !e.dry_run));
    const byStage: Record<string, number> = {};
    for (const s of steps) byStage[s.stage] = (byStage[s.stage] ?? 0) + s.cost_usd;
    return {
      run,
      cost_eur: toEur(r, steps.reduce((a, s) => a + s.cost_usd, 0)),
      tokens: steps.reduce((a, s) => a + s.tokens_in + s.tokens_out, 0),
      by_stage_eur: Object.fromEntries(Object.entries(byStage).map(([k, v]) => [k, toEur(r, v)])),
    };
  });
  return { weeks: perRun.slice(-8), total_eur: round(perRun.reduce((a, x) => a + x.cost_eur, 0)) };
}

/** Spend in USD on steps recorded since `sinceDay` (Lisbon YYYY-MM-DD), across runs. */
export function spendSince(store: Store, sinceDay: string): number {
  let t = 0;
  for (const run of runIds(store))
    for (const e of runEvents(store, run)) if (e.type === 'step' && !e.dry_run && lisbonDate(new Date(e.ts)) >= sinceDay) t += e.cost_usd;
  return round(t);
}

export function recentRuns(store: Store, n = 5) {
  return runIds(store)
    .slice(-n)
    .reverse()
    .map((run) => {
      const ev = runEvents(store, run).filter((e) => !e.dry_run);
      const stages: Record<string, string> = {};
      for (const e of ev) {
        if (e.type === 'stage_start') stages[e.stage] = `running since ${e.ts}`;
        if (e.type === 'stage_end') stages[e.stage] = `ok ${e.ts}`;
        if (e.type === 'stage_fail') stages[e.stage] = `FAILED ${e.ts}: ${e.error}`;
      }
      return { run, stages };
    });
}

export function criticNotes(store: Store, run?: string) {
  const r = run ?? runIds(store).at(-1);
  if (!r) return { run: null, rounds: [] };
  const rounds = runEvents(store, r)
    .filter((e): e is Extract<RunEvent, { type: 'critic' }> => e.type === 'critic')
    .map((e) => ({ ts: e.ts, round: e.round, verdict: e.verdict, notes: e.notes, dry_run: e.dry_run }));
  return { run: r, rounds };
}

export function topicsView(store: Store) {
  const t = readTopics(store);
  if (!t.topics.length) return null;
  const queue = t.topics.filter(isOpen).sort(byOrder);
  return {
    queue: queue.map(({ id, title, angle, tag, status, created }) => ({ id, title, angle, tag, status, created })),
    pending: queue.filter((x) => x.status === 'pending').map((x) => x.id),
    recent: t.topics
      .filter((x) => x.draft_status)
      .slice(-5)
      .map(({ id, title, draft_status, attempted, issue, pr }) => ({ id, title, draft_status, attempted, issue, pr })),
  };
}

export function statusView(store: Store) {
  const t = topicsView(store);
  const last = recentRuns(store, 1)[0];
  return {
    paused: isPaused(store),
    topics: t ? { queued: t.queue.length, pending: t.pending, last_written: t.recent.at(-1) ?? null } : null,
    last_run: last ?? null,
    spend_this_week_eur: toEur(rate(), spendSince(store, mondayOf(lisbonDate()))),
    pending_control: store.list('control').filter((f) => f.startsWith('run-')),
  };
}

export function decisionsThisWeek(store: Store, now = new Date()): Decision[] {
  return listDecisions(store, 'week', now);
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;
