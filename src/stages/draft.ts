import { eur } from '../config.ts';
import { P, type Candidate, type RunEvent, type Topic, type TopicsFile } from '../state.ts';
import { notify, recordDecision } from '../records.ts';
import { SpendCapExceeded } from '../run.ts';
import { research, SourcePack } from '../agents/researcher.ts';
import { writeAndReview } from '../agents/critic.ts';
import { buildFiles, openRadarPR, PublishCheckFailed, reportBudgetSkip, usedIssueNumbers, type PublishInput } from '../publisher/publish.ts';
import { runRecord } from '../publisher/post.ts';
import { isApproved, isOpen, lastAttempt, nextTopic, readTopics, updateTopics } from '../topics.ts';
import { runEvents, runIds } from '../views.ts';
import { currentRunId, lisbonDate, mondayOf } from '../util/time.ts';
import { errMsg, log } from '../util/log.ts';
import { depsFor, type StageEnv } from './env.ts';
import { editorLessons } from './revise.ts';
import { loadFeeds, loadStyle } from './inputs.ts';

type Step = Extract<RunEvent, { type: 'step' }>;

export type DraftResult =
  | { status: 'waiting'; run: string; reason: string }
  | { status: 'skipped'; run: string; reason: string }
  | { status: 'killed'; run: string; topic: string; notes: string[] }
  | { status: 'dry-run'; run: string; topic: string; dir: string; files: string[] }
  | { status: 'pr'; run: string; topic: string; url: string; branch: string };

/** Auto-approve each topic still pending after the window (all of them in a dry run). Returns the ids it approved. */
export function applyAutoApproval(env: StageEnv): string[] {
  const due = (t: Topic) => t.status === 'pending' && isOpen(t) && (env.dryRun || env.now().getTime() - Date.parse(t.created) >= env.cfg.auto_approve_hours * 3_600_000);
  const ids = readTopics(env.store).topics.filter(due).map((t) => t.id);
  if (!ids.length) return [];
  updateTopics(env.store, (cur) => {
    for (const t of cur.topics) if (ids.includes(t.id)) t.status = 'auto-approved';
  });
  const why = env.dryRun ? 'dry run' : `no reply within ${env.cfg.auto_approve_hours}h`;
  if (!env.dryRun) recordDecision(env.store, `Auto-approved ${ids.join(', ')} (${why})`, 'pipeline', 'pipeline', env.now());
  log.info('auto-approved pending topics', { ids, why });
  return ids;
}

/**
 * Radar has no publishing calendar: drafting runs often, and these limits keep the pace sane.
 * Returns why this run should not draft, or undefined to go ahead. A rerun from chat (--force) skips them.
 */
export async function cadenceBlock(env: StageEnv, t: TopicsFile): Promise<string | undefined> {
  const a = env.cfg.articles;
  const last = lastAttempt(t);
  if (last) {
    const h = (env.now().getTime() - Date.parse(last.attempted!)) / 3_600_000;
    if (h < a.min_hours_between) return `last attempt was ${h.toFixed(1)}h ago (minimum gap ${a.min_hours_between}h)`;
  }
  const monday = mondayOf(lisbonDate(env.now()));
  const thisWeek = t.topics.filter((x) => x.draft_status === 'pr' && x.attempted && lisbonDate(new Date(x.attempted)) >= monday).length;
  if (thisWeek >= a.max_per_week) return `${thisWeek} articles already this week (max ${a.max_per_week})`;
  if (env.gh) {
    const open = (await env.gh.listPRs(env.cfg.website_repo, 'open')).filter((p) => p.head.ref.startsWith('radar/')).length;
    if (open >= a.max_open_prs) return `${open} Radar PRs are waiting for review (max ${a.max_open_prs})`;
  }
  return undefined;
}

/** Scouting and planning since the previous attempt: each such step is counted in exactly one article. */
function sharedSteps(env: StageEnv, since: string | undefined, until: string): Step[] {
  const out: Step[] = [];
  for (const run of runIds(env.store).slice(-3)) {
    for (const e of runEvents(env.store, run)) {
      if (e.type !== 'step' || e.dry_run !== env.dryRun || (e.stage !== 'scout' && e.stage !== 'plan')) continue;
      if ((since && e.ts <= since) || e.ts > until) continue;
      out.push(e);
    }
  }
  return out;
}

async function nextIssue(env: StageEnv): Promise<{ issue: number; used: number[] }> {
  if (env.gh) {
    const used = await usedIssueNumbers(env.gh, env.cfg);
    return { issue: Math.max(0, ...used) + 1, used };
  }
  return { issue: 1, used: [] }; // dry run without a token: placeholder number
}

/** Writes ONE short article: the next approved topic in the queue. */
export async function draft(env: StageEnv): Promise<DraftResult> {
  const run = currentRunId(env.now());
  applyAutoApproval(env);
  const queue = readTopics(env.store);

  // A rerun from chat with nothing approved retries the most recent failed topic.
  let pick = nextTopic(queue);
  if (!pick && env.force) pick = lastAttempt(queue)?.draft_status === 'failed' ? lastAttempt(queue) : undefined;
  if (!pick) {
    const pending = queue.topics.filter((x) => isOpen(x) && !isApproved(x)).map((x) => x.id);
    return pending.length
      ? { status: 'waiting', run, reason: `topics waiting for approval: ${pending.join(', ')}` }
      : { status: 'skipped', run, reason: 'no approved topics in the queue (run the planner)' };
  }
  const topic: Topic = pick;
  if (!env.force && !env.dryRun) {
    const block = await cadenceBlock(env, queue);
    if (block) {
      log.info('not drafting yet', { reason: block });
      return { status: 'skipped', run, reason: block };
    }
  }

  const previous = lastAttempt(queue)?.attempted;
  const started = new Date().toISOString();
  const mark = (draft_status: NonNullable<Topic['draft_status']>, extra: Partial<Topic> = {}) => {
    if (env.dryRun) return;
    updateTopics(env.store, (cur) => {
      const x = cur.topics.find((y) => y.id === topic.id);
      if (x) Object.assign(x, { draft_status, attempted: env.now().toISOString(), ...extra });
    });
  };

  const deps = depsFor(env, run, 'draft');
  const pack = new SourcePack();
  const { issue, used } = await nextIssue(env);
  let writerStarted = false;
  const articleSteps = () => [
    ...sharedSteps(env, previous, started),
    ...deps.ctx.steps().filter((s) => s.dry_run === env.dryRun && s.stage === 'draft' && s.ts >= started),
  ];

  try {
    const { notes } = await research(deps, topic, pack, env.fetcher, env.cfg.researcher_max_steps);
    if (!pack.sources.length) throw new Error('the Researcher fetched no usable sources');

    const style = await loadStyle(env.cfg, env.gh, env.fixtures);
    writerStarted = true;
    const outcome = await writeAndReview(
      deps,
      { topic, notes, sources: pack.sources, style, words: env.cfg.articles.words, lessons: editorLessons(env, env.cfg.editor_lessons) },
      (round, v) => deps.ctx.event({ type: 'critic', round, verdict: v.verdict, notes: v.notes }),
    );
    const dir = `${P.drafts(run)}/${topic.id}`;
    env.store.writeJson(`${dir}/drafts.json`, { topic, outcome, sources: pack.sources, failed: pack.failed, notes });

    if (outcome.status === 'killed') {
      mark('killed');
      const last = outcome.history.at(-1)!.notes;
      if (!env.dryRun) recordDecision(env.store, `Killed draft for ${topic.id} "${topic.title}": critic failed it twice`, 'pipeline', 'pipeline', env.now());
      notify(env.store, 'run_failed', `Radar ${topic.id}: draft killed after 2 critic fails. Notes:\n${last.slice(0, 8).map((n) => `• ${n}`).join('\n')}`, env.dryRun);
      return { status: 'killed', run, topic: topic.id, notes: last };
    }

    const feeds = (await loadFeeds(env.cfg, env.gh, env.fixtures)).length;
    const steps = articleSteps();
    const dropped = env.store
      .readJson<Candidate[]>(P.candidates, [])
      .filter((c) => c.run === run && c.status === 'dropped')
      .slice(0, 20)
      .map((c) => ({ title: c.title, url: c.url, reason: `score ${c.score}: ${c.reason}` }));
    const input: PublishInput = {
      cfg: env.cfg,
      run,
      issue,
      date: lisbonDate(env.now()),
      tag: topic.tag,
      topic: topic.id,
      started,
      drafts: outcome.drafts,
      pack,
      steps,
      team: { roles: env.modelsCfg.roles, feeds, sources: pack.sources.length, criticRounds: outcome.rounds },
      critic: { verdict: 'pass', rounds: outcome.rounds, unresolved: [] },
      dropped,
      interventionsJsonl: env.store.readText(P.interventions) ?? '',
      usedIssues: used,
    };
    const built = buildFiles(input);

    if (env.dryRun) {
      for (const f of built.files) env.store.writeText(`${dir}/files/${f.path}`, f.content);
      log.info('dry run: stopped before the PR', { topic: topic.id, dir: env.store.writePath(`${dir}/files`) });
      return { status: 'dry-run', run, topic: topic.id, dir: env.store.writePath(`${dir}/files`), files: built.files.map((f) => f.path) };
    }
    if (!env.gh) throw new Error('PUBLISHER_GITHUB_TOKEN is not set; cannot open the PR');
    const pr = await openRadarPR(env.gh, input, built);
    mark('pr', { issue, pr: pr.html_url });
    notify(env.store, 'pr_opened', `Radar #${String(issue).padStart(3, '0')} PR is open: ${pr.html_url}\n"${outcome.drafts.pt.title}"\nCloudflare is building the preview. Cost €${built.costEur.toFixed(2)}.`);
    return { status: 'pr', run, topic: topic.id, url: pr.html_url, branch: pr.branch };
  } catch (e) {
    mark('failed');
    if (e instanceof SpendCapExceeded) {
      if (!env.dryRun) recordDecision(env.store, `Spend-cap stop in ${run}: ${eur(env.cfg, e.spent)} of €${env.cfg.spend_cap_eur.toFixed(2)}`, 'pipeline', 'pipeline', env.now());
      notify(env.store, 'spend_cap', `Radar ${run}: weekly spend cap hit (${eur(env.cfg, e.spent)} of €${env.cfg.spend_cap_eur.toFixed(2)}). Draft of ${topic.id} stopped.`, env.dryRun);
      if (!writerStarted && !env.dryRun && env.gh) {
        const record = runRecord({
          run,
          issue,
          slug: '',
          topic: topic.id,
          started,
          budgetEur: env.cfg.spend_cap_eur,
          eurPerUsd: env.cfg.eur_per_usd,
          steps: articleSteps(),
          critic: { verdict: 'none', rounds: 0, unresolved: [] },
          sources: pack.sources,
          failed: pack.failed,
          dropped: [],
        });
        try {
          await reportBudgetSkip(env.gh, env.cfg, issue, run, e.spent, record);
        } catch (err) {
          log.error('could not open the budget-skip issue', { error: errMsg(err) });
        }
      }
    }
    if (e instanceof PublishCheckFailed) {
      notify(env.store, 'run_failed', `Radar ${topic.id}: Publisher checks failed, no PR opened.\n${e.errors.slice(0, 8).join('\n')}`, env.dryRun);
    }
    throw e;
  }
}
