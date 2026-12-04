import { randomUUID } from 'node:crypto';
import { P, STAGES, type Stage } from '../state.ts';
import { byOrder, isOpen, readTopics, updateTopics } from '../topics.ts';
import { recordDecision, type ControlRequest } from '../records.ts';
import type { Store } from '../util/store.ts';

/**
 * Every write the secretary can make. Tools only PROPOSE one of these; it runs after you press Confirm.
 */
export type Action =
  | { kind: 'approve'; ids: string[] }
  | { kind: 'reject'; ids: string[] }
  | { kind: 'reorder'; ids: string[] }
  | { kind: 'requeue'; ids: string[] }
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
    case 'requeue':
      return `Put ${a.ids.join(', ')} back in the queue (approved, at the end)`;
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
  if (a.kind === 'approve' || a.kind === 'reject' || a.kind === 'reorder' || a.kind === 'requeue') {
    if (!a.ids.length) return 'no topic ids given';
    const t = readTopics(store);
    if (!t.topics.length) return 'there are no topics yet';
    const known = new Map(t.topics.map((x) => [x.id, x]));
    const bad = a.ids.filter((id) => !known.has(id));
    if (bad.length) return `unknown topic id(s): ${bad.join(', ')}`;
    if (a.kind === 'requeue') {
      const open = a.ids.filter((id) => isOpen(known.get(id)!));
      if (open.length) return `${open.join(', ')} ${open.length === 1 ? 'is' : 'are'} already in the queue`;
      return undefined;
    }
    const done = a.ids.filter((id) => !isOpen(known.get(id)!) && known.get(id)!.draft_status);
    if (done.length) return `${done.join(', ')} already drafted (use requeue to write it again)`;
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
      const t = updateTopics(store, (cur) => {
        for (const x of cur.topics) if (a.ids.includes(x.id) && !x.draft_status) x.status = status;
      });
      const names = a.ids.map((id) => `${id} "${t.topics.find((x) => x.id === id)?.title}"`);
      recordDecision(store, `${a.kind === 'approve' ? 'Approved' : 'Rejected'} ${names.join(', ')}`, 'chat', by, now);
      return describe(a);
    }
    case 'reorder': {
      const t = updateTopics(store, (cur) => {
        const open = cur.topics.filter(isOpen).sort(byOrder);
        const first = a.ids.map((id) => open.find((x) => x.id === id)).filter((x) => !!x);
        const rest = open.filter((x) => !a.ids.includes(x.id));
        [...first, ...rest].forEach((x, i) => (x.order = i + 1));
      });
      recordDecision(store, `Reordered the topic queue: ${t.topics.filter(isOpen).sort(byOrder).map((x) => x.id).join(' > ')}`, 'chat', by, now);
      return describe(a);
    }
    case 'requeue': {
      // A written, killed, failed or rejected topic goes back to the end of the queue, approved, as if new.
      const t = updateTopics(store, (cur) => {
        let last = Math.max(0, ...cur.topics.filter(isOpen).map((x) => x.order));
        for (const id of a.ids) {
          const x = cur.topics.find((y) => y.id === id);
          if (!x || isOpen(x)) continue;
          delete x.draft_status;
          delete x.attempted;
          delete x.issue;
          delete x.pr;
          x.status = 'approved';
          x.order = ++last;
        }
      });
      const names = a.ids.map((id) => `${id} "${t.topics.find((x) => x.id === id)?.title}"`);
      recordDecision(store, `Put back in the queue: ${names.join(', ')}`, 'chat', by, now);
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
