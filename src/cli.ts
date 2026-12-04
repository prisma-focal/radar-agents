import fs from 'node:fs';
import path from 'node:path';
import { capUsd, DATA_DIR, eur, loadModels, loadPipeline } from './config.ts';
import { resolveModels } from './llm/models.ts';
import { GitHub } from './publisher/github.ts';
import { PublishCheckFailed } from './publisher/publish.ts';
import { httpFetcher } from './agents/fetch.ts';
import { fixtureFetcher } from './stages/inputs.ts';
import { scout, scoutRunId } from './stages/scout.ts';
import { plan } from './stages/plan.ts';
import { draft } from './stages/draft.ts';
import { revise } from './stages/revise.ts';
import type { StageEnv } from './stages/env.ts';
import { RunContext, SpendCapExceeded } from './run.ts';
import { P, STAGES, type Stage } from './state.ts';
import { decisionsMarkdown, isPaused, notify, pendingRunRequests, recordDecision, recordIntervention, type ControlRequest } from './records.ts';
import type { Decision } from './state.ts';
import { Store } from './util/store.ts';
import { currentRunId, lisbonDate, mondayOf } from './util/time.ts';
import { errMsg, log } from './util/log.ts';
import { decisionsThisWeek, spendSince, statusView, topicsView, costs } from './views.ts';

const USAGE = `radar <command> [--dry-run] [--fixtures] [--force]

Stages:     scout | plan | draft | revise
Scheduled:  tick (control files, every minute) | digest | decisions-commit
Info:       status | costs

--dry-run   no PR, no notifications, no GitHub writes; state goes to data/dry-run/
--fixtures  canned models + fixture feeds/pages (default for --dry-run when OPENROUTER_API_KEY is unset)
--force     plan even when the queue is full / draft now, ignoring the pacing limits / revise without the quiet period`;

type Flags = { dryRun: boolean; fixtures: boolean; force: boolean };

function parseArgs(argv: string[]): { cmd: string; flags: Flags } {
  const cmd = argv.find((a) => !a.startsWith('-')) ?? 'help';
  const has = (f: string) => argv.includes(f);
  const dryRun = has('--dry-run');
  const fixtures = has('--fixtures') || (dryRun && !process.env.OPENROUTER_API_KEY);
  return { cmd, flags: { dryRun, fixtures, force: has('--force') } };
}

function realStore() {
  return new Store(DATA_DIR);
}

function buildEnv(flags: Flags): StageEnv {
  const store = flags.dryRun ? new Store(DATA_DIR, { overlay: path.join(DATA_DIR, 'dry-run') }) : realStore();
  const modelsCfg = loadModels();
  const cfg = loadPipeline();
  const token = process.env.PUBLISHER_GITHUB_TOKEN;
  return {
    store,
    cfg,
    modelsCfg,
    models: resolveModels(modelsCfg, { dryRun: flags.dryRun, fixtures: flags.fixtures, apiKey: process.env.OPENROUTER_API_KEY }),
    gh: token && !flags.fixtures ? new GitHub(token) : undefined,
    fetcher: flags.fixtures ? fixtureFetcher() : httpFetcher,
    dryRun: flags.dryRun,
    fixtures: flags.fixtures,
    force: flags.force,
    now: () => new Date(),
  };
}

function runIdFor(stage: Stage, env: StageEnv): string {
  if (stage === 'scout') return scoutRunId(env);
  return currentRunId(env.now());
}

/** Non-blocking per-stage lock: a second copy of the same stage exits instead of waiting. */
function tryLock(stage: string): (() => void) | undefined {
  const dir = path.join(DATA_DIR, 'state', `lock-${stage}`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try {
    fs.mkdirSync(dir);
  } catch {
    if (Date.now() - fs.statSync(dir).mtimeMs < 3 * 3_600_000) return undefined;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
  }
  return () => fs.rmSync(dir, { recursive: true, force: true });
}

export async function runStage(stage: Stage, flags: Flags): Promise<number> {
  if (isPaused(realStore())) {
    log.warn('pipeline is paused (data/control/paused); not starting', { stage });
    return 0;
  }
  const unlock = tryLock(stage);
  if (!unlock) {
    log.warn('stage already running; skipping', { stage });
    return 0;
  }
  const env = buildEnv(flags);
  const run = runIdFor(stage, env);
  const ctx = new RunContext(env.store, run, stage, env.dryRun, capUsd(env.cfg));
  ctx.event({ type: 'stage_start', info: { fixtures: flags.fixtures, force: flags.force } });
  log.info('stage start', { stage, run, dryRun: flags.dryRun, fixtures: flags.fixtures });
  try {
    const fn = { scout, plan, draft, revise }[stage];
    const result = await fn(env);
    ctx.event({ type: 'stage_end', info: result as Record<string, unknown> });
    log.info('stage end', { stage, run, result });
    return 0;
  } catch (e) {
    const capped = e instanceof SpendCapExceeded;
    ctx.event({ type: 'stage_fail', error: errMsg(e), reason: capped ? 'spend_cap' : undefined });
    log.error('stage failed', { stage, run, error: errMsg(e) });
    // draft notifies for these itself
    if (stage !== 'draft' || !(capped || e instanceof PublishCheckFailed)) {
      if (capped && !flags.dryRun) recordDecision(env.store, `Spend-cap stop in ${run} (${stage})`, 'pipeline', 'pipeline');
      notify(env.store, capped ? 'spend_cap' : 'run_failed', `Radar ${run}: ${stage} failed: ${errMsg(e)}`, flags.dryRun);
    }
    return 1;
  } finally {
    unlock();
  }
}

/** Every minute: pick up rerun requests and record pause/resume as human interventions. */
async function tick(): Promise<number> {
  const store = realStore();
  const seen = store.readJson<{ paused: boolean }>(P.controlSeen, { paused: false });
  const paused = isPaused(store);
  if (paused !== seen.paused) {
    const req = paused ? store.readJson<ControlRequest>(P.paused, { by: '?', at: '' }) : undefined;
    recordIntervention(store, paused ? 'pipeline paused' : 'pipeline resumed', req ? { by: req.by, reason: req.reason } : {});
    store.writeJson(P.controlSeen, { paused });
    log.info(paused ? 'pipeline paused' : 'pipeline resumed');
  }
  let rc = 0;
  for (const { stage, req } of pendingRunRequests(store)) {
    store.remove(P.runRequest(stage));
    recordIntervention(store, `manual rerun of ${stage}`, { by: req.by, requested: req.at, reason: req.reason });
    log.info('rerun requested', { stage, by: req.by });
    if (paused) {
      notify(store, 'info', `Rerun of ${stage} skipped: the pipeline is paused.`);
      continue;
    }
    // A rerun from chat means "do it now": skip the pacing limits and the full-queue guard.
    rc |= await runStage(stage, { dryRun: false, fixtures: false, force: true });
  }
  return rc;
}

async function digest(flags: Flags): Promise<number> {
  const store = realStore();
  const cfg = loadPipeline();
  const week = mondayOf(lisbonDate());
  const decisions = decisionsThisWeek(store);
  const t = topicsView(store);
  let published = 'n/a';
  let open = 'n/a';
  const token = process.env.PUBLISHER_GITHUB_TOKEN;
  if (token) {
    try {
      const gh = new GitHub(token);
      const closed = await gh.listPRs(cfg.website_repo, 'closed');
      published = String(closed.filter((p) => p.head.ref.startsWith('radar/') && p.merged_at && lisbonDate(new Date(p.merged_at)) >= week).length);
      const openPRs = (await gh.listPRs(cfg.website_repo, 'open')).filter((p) => p.head.ref.startsWith('radar/'));
      open = openPRs.length ? openPRs.map((p) => `#${p.number}`).join(', ') : 'none';
    } catch (e) {
      log.warn('digest: GitHub read failed', { error: errMsg(e) });
    }
  }
  const lines = [
    `Radar digest, week of ${week}`,
    `Decisions: ${decisions.length}`,
    ...decisions.slice(-3).map((d) => `• ${d.decision}`),
    `Cost this week: ${eur(cfg, spendSince(store, week))} (all time €${costs(store).total_eur.toFixed(2)})`,
    `Articles merged: ${published}`,
    `Open PRs: ${open}`,
    `Queue: ${t?.queue.length ?? 0} topic(s), pending ${t?.pending.length ? t.pending.join(', ') : 'none'}${isPaused(store) ? ' · PIPELINE PAUSED' : ''}`,
  ];
  const text = lines.slice(0, 9).join('\n');
  if (flags.dryRun) console.log(text);
  else notify(store, 'digest', text);
  return 0;
}

async function decisionsCommit(flags: Flags): Promise<number> {
  const store = realStore();
  const md = decisionsMarkdown(store.readJsonl<Decision>(P.decisions));
  if (flags.dryRun) {
    console.log(md);
    return 0;
  }
  const token = process.env.RADAR_AGENTS_GITHUB_TOKEN;
  if (!token) {
    log.error('RADAR_AGENTS_GITHUB_TOKEN is not set; cannot commit DECISIONS.md');
    return 1;
  }
  const cfg = loadPipeline();
  const branch = process.env.RADAR_AGENTS_BRANCH ?? 'main';
  const changed = await new GitHub(token).putFile(cfg.radar_agents_repo, 'DECISIONS.md', md, `Update DECISIONS.md (${lisbonDate()})`, branch);
  log.info(changed ? 'DECISIONS.md committed' : 'DECISIONS.md unchanged', { repo: cfg.radar_agents_repo, branch });
  return 0;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { cmd, flags } = parseArgs(argv);
  try {
    if ((STAGES as readonly string[]).includes(cmd)) return await runStage(cmd as Stage, flags);
    switch (cmd) {
      case 'tick':
        return await tick();
      case 'digest':
        return await digest(flags);
      case 'decisions-commit':
        return await decisionsCommit(flags);
      case 'status':
        console.log(JSON.stringify(statusView(realStore()), null, 2));
        return 0;
      case 'costs':
        console.log(JSON.stringify(costs(realStore(), { includeDryRun: flags.dryRun }), null, 2));
        return 0;
      default:
        console.log(USAGE);
        return cmd === 'help' || cmd === '--help' ? 0 : 2;
    }
  } catch (e) {
    log.error('command failed', { cmd, error: errMsg(e) });
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/cli.ts')) {
  main().then((code) => process.exit(code));
}
