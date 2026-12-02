import { P, type Candidate, type TopicsFile } from '../state.ts';
import { notify, recordDecision } from '../records.ts';
import { SpendCapExceeded } from '../run.ts';
import { research, SourcePack } from '../agents/researcher.ts';
import { writeAndReview } from '../agents/critic.ts';
import { buildFiles, openRadarPR, PublishCheckFailed, reportBudgetSkip, usedIssueNumbers, type PublishInput } from '../publisher/publish.ts';
import { runRecord } from '../publisher/post.ts';
import { fridayOnOrAfter, lisbonDate } from '../util/time.ts';
import { errMsg, log } from '../util/log.ts';
import { depsFor, type StageEnv } from './env.ts';
import { loadFeeds, loadStyle } from './inputs.ts';

export type DraftResult =
  | { status: 'waiting'; run: string; hoursLeft: number }
  | { status: 'skipped'; run: string; reason: string }
  | { status: 'killed'; run: string; notes: string[] }
  | { status: 'dry-run'; run: string; dir: string; files: string[] }
  | { status: 'pr'; run: string; url: string; branch: string };

/** Auto-approve topics still pending after the window. Returns false when we must keep waiting. */
export function applyAutoApproval(env: StageEnv, t: TopicsFile): { proceed: boolean; hoursLeft: number; changed: string[] } {
  const pending = t.topics.filter((x) => x.status === 'pending').map((x) => x.id);
  if (t.tip.status === 'pending') pending.push('tip');
  const ageH = (env.now().getTime() - Date.parse(t.created)) / 3_600_000;
  const hoursLeft = Math.max(0, env.cfg.auto_approve_hours - ageH);
  if (!pending.length) return { proceed: true, hoursLeft: 0, changed: [] };
  if (hoursLeft > 0 && !env.dryRun) return { proceed: false, hoursLeft, changed: [] };
  env.store.update<TopicsFile | null>(P.topics, null, (cur) => {
    if (!cur) return cur;
    for (const x of cur.topics) if (x.status === 'pending') x.status = 'auto-approved';
    if (cur.tip.status === 'pending') cur.tip.status = 'auto-approved';
    return cur;
  });
  const why = env.dryRun && hoursLeft > 0 ? 'dry run' : `no reply within ${env.cfg.auto_approve_hours}h`;
  if (!env.dryRun) recordDecision(env.store, `Auto-approved ${pending.join(', ')} for ${t.run} (${why})`, 'pipeline', 'pipeline', env.now());
  log.info('auto-approved pending topics', { run: t.run, ids: pending, why });
  return { proceed: true, hoursLeft: 0, changed: pending };
}

async function nextIssue(env: StageEnv): Promise<{ issue: number; used: number[] }> {
  if (env.gh) {
    const used = await usedIssueNumbers(env.gh, env.cfg);
    return { issue: Math.max(0, ...used) + 1, used };
  }
  return { issue: 1, used: [] }; // dry run without a token: placeholder number
}

export async function draft(env: StageEnv): Promise<DraftResult> {
  const t0 = env.store.readJson<TopicsFile | null>(P.topics, null);
  if (!t0) throw new Error('no data/topics.json yet: run `radar plan` first (or `radar plan --dry-run`)');
  const run = t0.run;
  if ((t0.drafted || t0.draft_status) && !env.force) {
    return { status: 'skipped', run, reason: `previous attempt: ${t0.draft_status ?? 'pr'} (rerun from chat or use --force)` };
  }
  const mark = (draft_status: NonNullable<TopicsFile['draft_status']>) => {
    if (!env.dryRun) env.store.update<TopicsFile | null>(P.topics, null, (cur) => (cur ? { ...cur, draft_status, drafted: cur.drafted || draft_status === 'pr' } : cur));
  };

  const gate = applyAutoApproval(env, t0);
  if (!gate.proceed) {
    log.info('waiting for topic approval', { run, hoursLeft: gate.hoursLeft });
    return { status: 'waiting', run, hoursLeft: Math.round(gate.hoursLeft * 10) / 10 };
  }
  const t = env.store.readJson<TopicsFile>(P.topics, t0);
  const ok = (s: string) => s === 'approved' || s === 'auto-approved';
  const stories = t.topics.filter((x) => ok(x.status)).sort((a, b) => a.order - b.order).slice(0, env.cfg.stories.max);
  if (stories.length < env.cfg.stories.min) {
    throw new Error(`only ${stories.length} approved topics; need at least ${env.cfg.stories.min}`);
  }

  const deps = depsFor(env, run, 'draft');
  const started = new Date().toISOString();
  const pack = new SourcePack();
  const { issue, used } = await nextIssue(env);
  let writerStarted = false;

  try {
    const notes = [];
    for (const s of stories) notes.push(await research(deps, s, pack, env.fetcher, env.cfg.researcher_max_steps));
    if (!pack.sources.length) throw new Error('the Researcher fetched no usable sources');

    const style = await loadStyle(env.cfg, env.gh, env.fixtures);
    writerStarted = true;
    const outcome = await writeAndReview(
      deps,
      { stories, tip: t.tip, notes, sources: pack.sources, style },
      (round, v) => deps.ctx.event({ type: 'critic', round, verdict: v.verdict, notes: v.notes }),
    );
    const dir = P.drafts(run);
    env.store.writeJson(`${dir}/drafts.json`, { outcome, sources: pack.sources, failed: pack.failed, notes });

    if (outcome.status === 'killed') {
      mark('killed');
      const last = outcome.history.at(-1)!.notes;
      if (!env.dryRun) recordDecision(env.store, `Killed draft for ${run}: critic failed it twice`, 'pipeline', 'pipeline', env.now());
      notify(env.store, 'run_failed', `Radar ${run}: draft killed after 2 critic fails. Notes:\n${last.slice(0, 8).map((n) => `• ${n}`).join('\n')}`, env.dryRun);
      return { status: 'killed', run, notes: last };
    }

    const feeds = (await loadFeeds(env.cfg, env.gh, env.fixtures)).length;
    const steps = deps.ctx.steps().filter((s) => s.dry_run === env.dryRun);
    const dropped = env.store
      .readJson<Candidate[]>(P.candidates, [])
      .filter((c) => c.run === run && c.status === 'dropped')
      .slice(0, 20)
      .map((c) => ({ title: c.title, url: c.url, reason: `score ${c.score}: ${c.reason}` }));
    const input: PublishInput = {
      cfg: env.cfg,
      run,
      issue,
      date: fridayOnOrAfter(lisbonDate(env.now())),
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
      log.info('dry run: stopped before the PR', { run, dir: env.store.writePath(`${dir}/files`) });
      return { status: 'dry-run', run, dir: env.store.writePath(`${dir}/files`), files: built.files.map((f) => f.path) };
    }
    if (!env.gh) throw new Error('PUBLISHER_GITHUB_TOKEN is not set; cannot open the PR');
    const pr = await openRadarPR(env.gh, input, built);
    mark('pr');
    notify(env.store, 'pr_opened', `Radar #${String(issue).padStart(3, '0')} PR is open: ${pr.html_url}\nCloudflare is building the preview. Cost $${built.costTotal.toFixed(2)}.`);
    return { status: 'pr', run, url: pr.html_url, branch: pr.branch };
  } catch (e) {
    mark('failed');
    if (e instanceof SpendCapExceeded) {
      if (!env.dryRun) recordDecision(env.store, `Spend-cap stop in ${run}: $${e.spent.toFixed(2)} of $${e.cap.toFixed(2)}`, 'pipeline', 'pipeline', env.now());
      notify(env.store, 'spend_cap', `Radar ${run}: spend cap hit ($${e.spent.toFixed(2)} of $${e.cap.toFixed(2)}). Draft stopped.`, env.dryRun);
      if (!writerStarted && !env.dryRun && env.gh) {
        const steps = deps.ctx.steps().filter((s) => !s.dry_run);
        const record = runRecord({
          run,
          issue,
          slug: '',
          started,
          budget: env.cfg.spend_cap_usd,
          steps,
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
      notify(env.store, 'run_failed', `Radar ${run}: Publisher checks failed, no PR opened.\n${e.errors.slice(0, 8).join('\n')}`, env.dryRun);
    }
    throw e;
  }
}
