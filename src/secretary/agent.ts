import { generateText, isStepCount, tool, type LanguageModel, type ModelMessage } from 'ai';
import { z } from 'zod';
import { STAGES } from '../state.ts';
import type { Store } from '../util/store.ts';
import { listDecisions, formatDecision } from '../records.ts';
import { costs, criticNotes, recentRuns, statusView, topicsView } from '../views.ts';
import { describe, validate, type Action, type PendingActions, type Pending } from './actions.ts';
import type { GitHub } from '../publisher/github.ts';
import { errMsg, log } from '../util/log.ts';

export const SECRETARY_SYSTEM = `You are the secretary of the Radar agent pipeline that writes short AI articles for prismafocal.pt. You talk only to Nuno, its editor, on Telegram.
- Radar is a rolling queue of topics, one short article each. There is no weekly issue. Drafting runs often and the pipeline's own limits (gap between articles, per-week maximum, open PRs) set the pace.
- Money is always in euros (€).
- Answer briefly, in the language he writes in (PT-PT or English). Plain text, no Markdown tables.
- Use the read tools to answer questions about status, costs, topics, critic notes, runs, decisions and open PRs. Don't guess numbers.
- For changes, call a propose_* tool. Nothing changes until Nuno presses Confirm on the button that follows your reply, so say "confirm below" rather than "done".
- You cannot merge PRs, publish, touch Cloudflare or edit posts. If asked, say so and point to the PR on GitHub.
- Topic ids look like t1, t2, t17… A productivity tip is just a topic tagged "productivity".`;

export type SecretaryDeps = {
  store: Store;
  pending: PendingActions;
  model: LanguageModel;
  modelId: string;
  github?: { client: GitHub; repo: string };
};

export function buildTools(deps: SecretaryDeps, proposed: Pending[]) {
  const propose = (action: Action) => {
    const err = validate(deps.store, action);
    if (err) return { error: err };
    const p = deps.pending.propose(action, describe(action));
    proposed.push(p);
    return { proposed: p.summary, status: 'awaiting Nuno’s confirmation button; nothing has changed yet' };
  };
  const ids = z.array(z.string()).min(1).describe('topic ids like t1, t12');
  return {
    get_status: tool({ description: 'Pipeline status: paused?, topic queue, last run, spend this week (EUR)', inputSchema: z.object({}), execute: async () => statusView(deps.store) }),
    get_costs: tool({ description: 'Cost per week (EUR, tokens, by stage)', inputSchema: z.object({}), execute: async () => costs(deps.store) }),
    get_topics: tool({ description: 'The topic queue (pending and approved, in order) and recently written topics with their PRs', inputSchema: z.object({}), execute: async () => topicsView(deps.store) ?? { none: true } }),
    get_critic_notes: tool({
      description: 'Critic verdicts and notes for a run (default: latest)',
      inputSchema: z.object({ run: z.string().optional().describe('e.g. 2026-w49') }),
      execute: async ({ run }) => criticNotes(deps.store, run),
    }),
    get_recent_runs: tool({ description: 'Recent runs and the state of each stage', inputSchema: z.object({}), execute: async () => recentRuns(deps.store) }),
    get_decisions: tool({
      description: 'Decision log: last 10, this week ("week"), or matching a keyword',
      inputSchema: z.object({ query: z.string().optional() }),
      execute: async ({ query }) => listDecisions(deps.store, query).map(formatDecision),
    }),
    list_open_prs: tool({
      description: 'Open Radar PRs on the website repo (read-only)',
      inputSchema: z.object({}),
      execute: async () => {
        if (!deps.github) return { error: 'no read-only GitHub token configured' };
        try {
          const prs = await deps.github.client.listPRs(deps.github.repo, 'open');
          return prs.filter((p) => p.head.ref.startsWith('radar/')).map((p) => ({ number: p.number, title: p.title, url: p.html_url, opened: p.created_at }));
        } catch (e) {
          return { error: errMsg(e) };
        }
      },
    }),
    propose_approve_topics: tool({ description: 'Propose approving topics', inputSchema: z.object({ ids }), execute: async ({ ids }) => propose({ kind: 'approve', ids }) }),
    propose_reject_topics: tool({ description: 'Propose dropping topics', inputSchema: z.object({ ids }), execute: async ({ ids }) => propose({ kind: 'reject', ids }) }),
    propose_reorder_topics: tool({
      description: 'Propose a new order: the given ids go first, in this order; the rest keep their order',
      inputSchema: z.object({ ids: z.array(z.string()).min(1) }),
      execute: async ({ ids }) => propose({ kind: 'reorder', ids }),
    }),
    propose_requeue_topics: tool({
      description: 'Propose putting topics that were already written, killed, failed or rejected back in the queue (approved, at the end), so they get written again as articles',
      inputSchema: z.object({ ids }),
      execute: async ({ ids }) => propose({ kind: 'requeue', ids }),
    }),
    propose_rerun_stage: tool({
      description: 'Propose rerunning a pipeline stage now',
      inputSchema: z.object({ stage: z.enum(STAGES) }),
      execute: async ({ stage }) => propose({ kind: 'rerun', stage }),
    }),
    propose_pause: tool({ description: 'Propose pausing the pipeline', inputSchema: z.object({ reason: z.string().optional() }), execute: async ({ reason }) => propose({ kind: 'pause', reason }) }),
    propose_resume: tool({ description: 'Propose resuming the pipeline', inputSchema: z.object({}), execute: async () => propose({ kind: 'resume' }) }),
  };
}

/** Daily spend guard for the chat agent (in memory; resets at midnight UTC or on restart). */
export class DailyBudget {
  private day = '';
  private spent = 0;
  constructor(
    readonly capUsd: number,
    readonly label = `$${capUsd}`,
  ) {}
  add(usd: number) {
    this.roll();
    this.spent += usd;
  }
  exhausted() {
    this.roll();
    return this.spent >= this.capUsd;
  }
  private roll() {
    const d = new Date().toISOString().slice(0, 10);
    if (d !== this.day) {
      this.day = d;
      this.spent = 0;
    }
  }
}

export async function chat(deps: SecretaryDeps, history: ModelMessage[], text: string, budget: DailyBudget) {
  if (budget.exhausted()) return { reply: `Daily secretary budget (${budget.label}) reached. Commands still work: /status, /decisions.`, proposed: [] as Pending[] };
  const proposed: Pending[] = [];
  const res = await generateText({
    model: deps.model,
    system: SECRETARY_SYSTEM,
    messages: [...history, { role: 'user', content: text }],
    tools: buildTools(deps, proposed),
    stopWhen: isStepCount(6),
    maxRetries: 1,
  });
  const cost = res.steps.reduce((a, s) => a + (((s.providerMetadata?.openrouter?.usage as { cost?: number }) ?? {}).cost ?? 0), 0);
  budget.add(cost);
  log.info('secretary turn', { model: deps.modelId, tokens_in: res.totalUsage.inputTokens, tokens_out: res.totalUsage.outputTokens, cost_usd: cost, proposed: proposed.length });
  history.push({ role: 'user', content: text }, { role: 'assistant', content: res.text || '(no text)' });
  if (history.length > 20) history.splice(0, history.length - 20);
  return { reply: res.text || (proposed.length ? 'Confirm below.' : 'OK.'), proposed };
}
