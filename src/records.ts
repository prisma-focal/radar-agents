import { randomUUID } from 'node:crypto';
import type { Store } from './util/store.ts';
import { P, type Decision, type Notification, STAGES, type Stage } from './state.ts';
import { lisbonDate, mondayOf } from './util/time.ts';
import { log } from './util/log.ts';

// ---- decisions -------------------------------------------------------------

export function recordDecision(store: Store, decision: string, source: Decision['source'], by: string, now = new Date()) {
  const d: Decision = { date: now.toISOString(), decision, source, by };
  store.appendJsonl(P.decisions, d);
  return d;
}

export function listDecisions(store: Store, query?: string, now = new Date()): Decision[] {
  const all = store.readJsonl<Decision>(P.decisions);
  if (!query) return all.slice(-10);
  if (query === 'week') {
    const monday = mondayOf(lisbonDate(now));
    return all.filter((d) => lisbonDate(new Date(d.date)) >= monday);
  }
  const q = query.toLowerCase();
  return all.filter((d) => d.decision.toLowerCase().includes(q)).slice(-10);
}

export const formatDecision = (d: Decision) => `${lisbonDate(new Date(d.date))} · ${d.decision} (${d.source}, ${d.by})`;

/** DECISIONS.md, regenerated in full from decisions.jsonl and grouped by ISO week (newest first). */
export function decisionsMarkdown(all: Decision[]): string {
  const byWeek = new Map<string, Decision[]>();
  for (const d of all) {
    const wk = mondayOf(lisbonDate(new Date(d.date)));
    byWeek.set(wk, [...(byWeek.get(wk) ?? []), d]);
  }
  const lines = ['# Decisions', '', 'Generated weekly from `data/decisions.jsonl` on Monolith. Do not edit by hand.', ''];
  for (const wk of [...byWeek.keys()].sort().reverse()) {
    lines.push(`## Week of ${wk}`, '');
    for (const d of byWeek.get(wk)!) lines.push(`- ${lisbonDate(new Date(d.date))}: ${d.decision} _(${d.source}, ${d.by})_`);
    lines.push('');
  }
  return lines.join('\n');
}

// ---- interventions ---------------------------------------------------------

export function recordIntervention(store: Store, what: string, extra: Record<string, unknown> = {}) {
  store.appendJsonl(P.interventions, { date: new Date().toISOString(), what, ...extra });
}

// ---- notifications (radar-cron writes, the secretary delivers) -------------

export function notify(store: Store, kind: Notification['kind'], text: string, dryRun = false) {
  if (dryRun) {
    log.info('notification (dry run, not sent)', { kind, text });
    return;
  }
  const n: Notification = { id: randomUUID(), ts: new Date().toISOString(), kind, text };
  store.appendJsonl(P.notifications, n);
}

// ---- control files ---------------------------------------------------------

export type ControlRequest = { by: string; at: string; reason?: string };

export const isPaused = (store: Store) => store.exists(P.paused);

export function pendingRunRequests(store: Store): { stage: Stage; req: ControlRequest }[] {
  const out: { stage: Stage; req: ControlRequest }[] = [];
  for (const stage of STAGES) {
    if (store.exists(P.runRequest(stage))) out.push({ stage, req: store.readJson<ControlRequest>(P.runRequest(stage), { by: '?', at: '' }) });
  }
  return out;
}
