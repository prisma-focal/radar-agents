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
  reviseState: 'state/revise.json',
  editorFeedback: 'editor-feedback.jsonl',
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

/** Tags a Radar article may carry (a subset of the site's fixed list; the pipeline never invents one). */
export const ARTICLE_TAGS = ['news', 'tools', 'productivity', 'numbers'] as const;
export type ArticleTag = (typeof ARTICLE_TAGS)[number];

/** One topic = one short, standalone article. Topics wait in a rolling queue; there is no weekly issue. */
export const Topic = z.object({
  id: z.string(), // t1, t2, … (never reused)
  title: z.string(),
  angle: z.string(),
  why: z.string(),
  urls: z.array(z.string()),
  tag: z.enum(ARTICLE_TAGS).default('news'),
  status: TopicStatus,
  order: z.number().int(),
  created: z.string(), // ISO timestamp; auto-approval counts from here
  /** Set by a real (non-dry) draft attempt. A topic with a draft_status has left the queue. */
  draft_status: z.enum(['pr', 'killed', 'failed']).optional(),
  attempted: z.string().optional(), // ISO timestamp of that attempt
  issue: z.number().int().optional(), // the article's running number (NNN) once a PR is open
  pr: z.string().optional(),
});
export type Topic = z.infer<typeof Topic>;

export const TopicsFile = z.object({
  next_id: z.number().int().positive().default(1),
  topics: z.array(Topic).default([]),
});
export type TopicsFile = z.infer<typeof TopicsFile>;

export type Decision = { date: string; decision: string; source: 'pipeline' | 'chat'; by: string };

export type Notification = {
  id: string;
  ts: string;
  kind: 'topics_ready' | 'pr_opened' | 'revised' | 'run_failed' | 'spend_cap' | 'digest' | 'feed_suggestions' | 'info';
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

export const STAGES = ['scout', 'plan', 'draft', 'revise'] as const;
export type Stage = (typeof STAGES)[number];
