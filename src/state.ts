import { z } from 'zod';

/** Shapes of the files under data/. Both services import these. */

export const P = {
  ledger: 'ledger.json',
  candidates: 'candidates.json',
  feedSuggestions: 'feed-suggestions.json',
  topics: 'topics.json',
  decisions: 'decisions.jsonl',
  interventions: 'interventions.jsonl',
  notifications: 'notifications.jsonl',
  run: (run: string) => `runs/${run}.jsonl`,
  drafts: (run: string) => `drafts/${run}`,
  control: 'control',
  paused: 'control/paused',
  runRequest: (stage: string) => `control/run-${stage}`,
  secretaryCursor: 'control/secretary-cursor.json',
  controlSeen: 'state/control-seen.json',
  issueState: 'state/issues.json',
} as const;

export const Candidate = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  source: z.string(),
  published: z.string().optional(),
  summary: z.string().default(''),
  score: z.number(),
  reason: z.string().default(''),
  run: z.string(),
  status: z.enum(['new', 'planned', 'dropped']).default('new'),
  found: z.string(),
});
export type Candidate = z.infer<typeof Candidate>;

export const TopicStatus = z.enum(['pending', 'approved', 'auto-approved', 'rejected']);
export type TopicStatus = z.infer<typeof TopicStatus>;

export const Topic = z.object({
  id: z.string(), // t1, t2, …
  title: z.string(),
  angle: z.string(),
  why: z.string(),
  urls: z.array(z.string()),
  status: TopicStatus,
  order: z.number().int(),
});
export type Topic = z.infer<typeof Topic>;

export const TopicsFile = z.object({
  run: z.string(),
  created: z.string(), // ISO timestamp
  topics: z.array(Topic),
  tip: z.object({ title: z.string(), idea: z.string(), status: TopicStatus }),
  drafted: z.boolean().default(false),
  /** Set by a real (non-dry) draft attempt. Scheduled retries skip once set; a manual rerun (--force) ignores it. */
  draft_status: z.enum(['pr', 'killed', 'failed']).optional(),
});
export type TopicsFile = z.infer<typeof TopicsFile>;

export type Decision = { date: string; decision: string; source: 'pipeline' | 'chat'; by: string };

export type Notification = {
  id: string;
  ts: string;
  kind: 'topics_ready' | 'pr_opened' | 'run_failed' | 'spend_cap' | 'digest' | 'feed_suggestions' | 'info';
  text: string;
};

/** One line in data/runs/<run>.jsonl. */
export type RunEvent =
  | {
      type: 'step';
      ts: string;
      run: string;
      stage: string;
      agent: string;
      model: string;
      lang: 'en' | 'pt' | null;
      tokens_in: number;
      tokens_out: number;
      cost_usd: number;
      cost_estimated?: boolean;
      ms: number;
      dry_run: boolean;
      note?: string;
    }
  | { type: 'stage_start' | 'stage_end'; ts: string; run: string; stage: string; dry_run: boolean; info?: Record<string, unknown> }
  | { type: 'stage_fail'; ts: string; run: string; stage: string; dry_run: boolean; error: string; reason?: string }
  | { type: 'critic'; ts: string; run: string; stage: string; dry_run: boolean; round: number; verdict: 'pass' | 'fail'; notes: string[] };

export const STAGES = ['scout', 'plan', 'draft'] as const;
export type Stage = (typeof STAGES)[number];
