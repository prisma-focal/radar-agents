import { P, Topic, TopicsFile } from './state.ts';
import type { Store } from './util/store.ts';

/**
 * The rolling topic queue in data/topics.json. Both services read it through here, so a file written
 * by the old weekly pipeline ({ run, topics, tip, drafted }) is converted on the fly.
 */

const EMPTY: TopicsFile = { next_id: 1, topics: [] };

type LegacyFile = {
  run: string;
  created: string;
  topics: { id: string; title: string; angle: string; why: string; urls: string[]; status: Topic['status']; order: number }[];
  tip?: { title: string; idea: string; status: Topic['status'] };
  drafted?: boolean;
  draft_status?: 'pr' | 'killed' | 'failed';
};

export function normalizeTopics(raw: unknown): TopicsFile {
  if (!raw || typeof raw !== 'object') return structuredClone(EMPTY);
  if ('tip' in raw || 'run' in raw) {
    const old = raw as LegacyFile;
    // A weekly issue that was already drafted used up its topics.
    const done = old.drafted || old.draft_status ? (old.draft_status ?? 'pr') : undefined;
    const topics: Topic[] = old.topics.map((t, i) => ({
      ...t,
      id: `t${i + 1}`,
      tag: 'news',
      created: old.created,
      ...(done ? { draft_status: done, attempted: old.created } : {}),
    }));
    if (old.tip) {
      topics.push({
        id: `t${topics.length + 1}`,
        title: old.tip.title,
        angle: old.tip.idea,
        why: 'A practical tip anyone can try in 10 minutes.',
        urls: [],
        tag: 'productivity',
        status: old.tip.status,
        order: topics.length + 1,
        created: old.created,
        ...(done ? { draft_status: done, attempted: old.created } : {}),
      });
    }
    return { next_id: topics.length + 1, topics };
  }
  return TopicsFile.parse(raw);
}

export const readTopics = (store: Store): TopicsFile => normalizeTopics(store.readJson<unknown>(P.topics, null));

/** Locked read-modify-write of the queue. */
export function updateTopics(store: Store, fn: (t: TopicsFile) => TopicsFile | void): TopicsFile {
  return store.update<unknown>(P.topics, null, (cur) => {
    const t = normalizeTopics(cur);
    return fn(t) ?? t;
  }) as TopicsFile;
}

export const isApproved = (t: Topic) => t.status === 'approved' || t.status === 'auto-approved';

/** Still waiting to be written: not rejected and never attempted. */
export const isOpen = (t: Topic) => t.status !== 'rejected' && !t.draft_status;

export const byOrder = (a: Topic, b: Topic) => a.order - b.order;

/** The next topic the Writer should take: the first approved, unattempted one by order. */
export const nextTopic = (t: TopicsFile): Topic | undefined => t.topics.filter((x) => isOpen(x) && isApproved(x)).sort(byOrder)[0];

/** Most recent real draft attempt (any outcome). */
export function lastAttempt(t: TopicsFile): Topic | undefined {
  return t.topics.filter((x) => x.attempted).sort((a, b) => Date.parse(b.attempted!) - Date.parse(a.attempted!))[0];
}
