import { randomUUID } from 'node:crypto';
import { P, STAGES, type Stage, type TopicsFile } from '../state.ts';
import { recordDecision, type ControlRequest } from '../records.ts';
import type { Store } from '../util/store.ts';

/**
 * Every write the secretary can make. Tools only PROPOSE one of these; it runs after you press Confirm.
 */
export type Action =
  | { kind: 'approve'; ids: string[] }
  | { kind: 'reject'; ids: string[] }
  | { kind: 'reorder'; ids: string[] }
  | { kind: 'rerun'; stage: Stage }
  | { kind: 'pause'; reason?: string }
  | { kind: 'resume' };

export type Pending = { id: string; action: Action; summary: string; created: number };

const TTL_MS = 30 * 60_000;

export class PendingActions {
  private readonly items = new Map<string, Pending>();

  propose(action: Action, summary: string): Pending {
    const p = { id: randomUUID().slice(0, 8), action, summary, created: Date.now() };
    this.items.set(p.id, p);
    return p;
  }

  /** Removes and returns the action if it exists and hasn't expired. */
  take(id: string, now = Date.now()): Pending | undefined {
    const p = this.items.get(id);
    this.items.delete(id);
    if (!p || now - p.created > TTL_MS) return undefined;
    return p;
  }

  cancel(id: string) {
    return this.items.delete(id);
  }
}

export function describe(a: Action): string {
  switch (a.kind) {
    case 'approve':
      return `Approve ${a.ids.join(', ')}`;
    case 'reject':
      return `Drop ${a.ids.join(', ')}`;
    case 'reorder':
      return `Reorder topics: ${a.ids.join(' > ')} first`;
    case 'rerun':
      return `Rerun the ${a.stage} stage now`;
    case 'pause':
      return `Pause the pipeline${a.reason ? ` (${a.reason})` : ''}`;
    case 'resume':
      return 'Resume the pipeline';
  }
}

/** Check an action against current state before proposing it (unknown ids, bad stage…). */
export function validate(store: Store, a: Action): string | undefined {
  if (a.kind === 'rerun' && !(STAGES as readonly string[]).includes(a.stage)) return `unknown stage ${a.stage}`;
  if (a.kind === 'approve' || a.kind === 'reject' || a.kind === 'reorder') {
    const t = store.readJson<TopicsFile | null>(P.topics, null);
    if (!t) return 'there are no topics yet';
    if (t.drafted) return `topics for ${t.run} were already drafted`;
    const known = new Set([...t.topics.map((x) => x.id), ...(a.kind === 'reorder' ? [] : ['tip'])]);
    const bad = a.ids.filter((id) => !known.has(id));
    if (bad.length) return `unknown topic id(s): ${bad.join(', ')}`;
    if (!a.ids.length) return 'no topic ids given';
  }
  return undefined;
}

/** Runs a confirmed action. Writes only topics.json, decisions.jsonl and control/ (enforced by the secretary's Store). */
export function execute(store: Store, a: Action, by: string): string {
  const now = new Date();
  const req: ControlRequest = { by, at: now.toISOString() };
  switch (a.kind) {
    case 'approve':
    case 'reject': {
      const status = a.kind === 'approve' ? 'approved' : 'rejected';
      const t = store.update<TopicsFile | null>(P.topics, null, (cur) => {
        if (!cur) throw new Error('no topics');
        for (const x of cur.topics) if (a.ids.includes(x.id)) x.status = status;
        if (a.ids.includes('tip')) cur.tip.status = status;
        return cur;
      })!;
      const names = a.ids.map((id) => (id === 'tip' ? `tip "${t.tip.title}"` : `${id} "${t.topics.find((x) => x.id === id)?.title}"`));
      recordDecision(store, `${a.kind === 'approve' ? 'Approved' : 'Rejected'} ${names.join(', ')} (${t.run})`, 'chat', by, now);
      return describe(a);
    }
    case 'reorder': {
      const t = store.update<TopicsFile | null>(P.topics, null, (cur) => {
        if (!cur) throw new Error('no topics');
        const rest = [...cur.topics].sort((x, y) => x.order - y.order).filter((x) => !a.ids.includes(x.id));
        const first = a.ids.map((id) => cur.topics.find((x) => x.id === id)!).filter(Boolean);
        [...first, ...rest].forEach((x, i) => (x.order = i + 1));
        return cur;
      })!;
      recordDecision(store, `Reordered topics for ${t.run}: ${[...t.topics].sort((x, y) => x.order - y.order).map((x) => x.id).join(' > ')}`, 'chat', by, now);
      return describe(a);
    }
    case 'rerun':
      store.writeJson(P.runRequest(a.stage), req);
      recordDecision(store, `Requested a rerun of ${a.stage}`, 'chat', by, now);
      return `${describe(a)}: radar-cron picks it up within a minute`;
    case 'pause':
      store.writeJson(P.paused, { ...req, reason: a.reason });
      recordDecision(store, `Paused the pipeline${a.reason ? `: ${a.reason}` : ''}`, 'chat', by, now);
      return describe(a);
    case 'resume':
      store.remove(P.paused);
      recordDecision(store, 'Resumed the pipeline', 'chat', by, now);
      return describe(a);
  }
}
