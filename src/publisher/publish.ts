import { toEur, type PipelineConfig } from '../config.ts';
import type { ArticleTag, RunEvent } from '../state.ts';
import type { SourcePack } from '../agents/researcher.ts';
import type { Draft, Lang } from '../agents/writer.ts';
import { checkIssuePair, type PostFile } from './checks.ts';
import type { GitHub } from './github.ts';
import { buildPost, modelsFor, perLanguage, prBody, runRecord, slugFor, teamFor, type TeamInfo } from './post.ts';

type Step = Extract<RunEvent, { type: 'step' }>;

export class PublishCheckFailed extends Error {
  constructor(readonly errors: string[]) {
    super(`content contract checks failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }
}

/** Running numbers already taken: files on main plus any radar/NNN branch (e.g. an unmerged PR). */
export async function usedIssueNumbers(gh: GitHub, cfg: PipelineConfig): Promise<number[]> {
  const names = await gh.listDir(cfg.website_repo, 'src/content/radar/en', cfg.website_branch);
  const fromFiles = names.map((n) => /^(\d{3})-/.exec(n)?.[1]).filter(Boolean).map(Number);
  const fromBranches = (await gh.listBranches(cfg.website_repo, 'radar/')).map((b) => /^radar\/(\d{3})$/.exec(b)?.[1]).filter(Boolean).map(Number);
  return [...new Set([...fromFiles, ...fromBranches])];
}

export type PublishInput = {
  cfg: PipelineConfig;
  run: string; // ISO week (the budget window)
  issue: number; // the article's running number
  date: string; // the day the PR opens; Nuno may change it before merging
  tag: ArticleTag;
  topic: string; // topic id, for the run record
  started: string;
  drafts: Record<Lang, Draft>;
  pack: SourcePack;
  /** This article's steps: its own research/writing/review plus its share of scouting and planning. */
  steps: Step[];
  team: TeamInfo;
  critic: { verdict: string; rounds: number; unresolved: string[] };
  dropped: { title: string; url: string; reason: string }[];
  interventionsJsonl: string;
  usedIssues: number[];
};

/** Plain code, no LLM: build the two posts + run record (+ interventions copy) and run the site's checks. */
export function buildFiles(input: PublishInput): { slug: string; files: PostFile[]; warnings: string[]; costEur: number } {
  const slug = slugFor(input.issue, input.drafts.en.slug_topic);
  const totals = perLanguage(input.steps);
  const agentMinutes = Math.max(1, Math.round(totals.total.ms / 60_000));
  const files: PostFile[] = [];
  for (const lang of ['pt', 'en'] as const) {
    const mine = totals[lang];
    files.push({
      path: `src/content/radar/${lang}/${slug}.md`,
      content: buildPost({
        lang,
        draft: input.drafts[lang],
        tag: input.tag,
        issue: input.issue,
        date: input.date,
        run: input.run,
        sources: input.pack.sources,
        models: modelsFor(lang, input.steps),
        tokens: mine.tokens,
        costEur: toEur(input.cfg, mine.cost),
        team: teamFor(lang, input.team),
        agentMinutes,
        criticRounds: input.critic.rounds,
        editor: input.cfg.editor,
      }),
    });
  }
  const { errors, warnings } = checkIssuePair(files, input.usedIssues);
  if (errors.length) throw new PublishCheckFailed(errors);

  const record = runRecord({
    run: input.run,
    issue: input.issue,
    slug,
    topic: input.topic,
    started: input.started,
    budgetEur: input.cfg.spend_cap_eur,
    eurPerUsd: input.cfg.eur_per_usd,
    steps: input.steps,
    critic: input.critic,
    sources: input.pack.sources,
    failed: input.pack.failed,
    dropped: input.dropped,
  });
  files.push({ path: `radar-runs/${slug}.json`, content: JSON.stringify(record, null, 2) + '\n' });
  if (input.interventionsJsonl.trim()) files.push({ path: 'radar-runs/interventions.jsonl', content: input.interventionsJsonl });
  return { slug, files, warnings, costEur: toEur(input.cfg, totals.total.cost) };
}

/** Branch radar/NNN from latest main, one commit, open the PR. Refuses anything that would touch main. */
export async function openRadarPR(gh: GitHub, input: PublishInput, built: ReturnType<typeof buildFiles>) {
  const nnn = String(input.issue).padStart(3, '0');
  const branch = `radar/${nnn}`;
  const base = input.cfg.website_branch;
  if (!/^radar\/\d{3}$/.test(branch) || branch === base || branch === 'main') throw new Error(`refusing to push to ${branch}`);
  if (await gh.branchSha(input.cfg.website_repo, branch)) throw new Error(`branch ${branch} already exists`);
  await gh.commitToNewBranch(input.cfg.website_repo, base, branch, built.files, `Radar #${nnn}: ${input.drafts.pt.title}\n\nTopic ${input.topic} (${input.run}), opened by the Radar Publisher.`);
  const pr = await gh.openPR(
    input.cfg.website_repo,
    branch,
    base,
    `Radar #${nnn}: ${input.drafts.pt.title}`,
    prBody({ critic: input.critic, costEur: built.costEur, budgetEur: input.cfg.spend_cap_eur, sources: input.pack.sources, failed: input.pack.failed, warnings: built.warnings }),
  );
  return { branch, ...pr };
}

/** If the budget guard trips before the Writer, open an issue "Radar #NNN: skipped (budget)" with the run record. */
export async function reportBudgetSkip(gh: GitHub, cfg: PipelineConfig, issue: number, run: string, spentUsd: number, record: unknown) {
  const nnn = String(issue).padStart(3, '0');
  return gh.openIssue(
    cfg.website_repo,
    `Radar #${nnn}: skipped (budget)`,
    `The week ${run} reached its spend cap (€${toEur(cfg, spentUsd).toFixed(4)} of €${cfg.spend_cap_eur.toFixed(2)}) before the Writer step. No post files.\n\n<details><summary>Run record</summary>\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n</details>`,
  );
}
