import type { PipelineConfig } from '../config.ts';
import type { RunEvent } from '../state.ts';
import type { SourcePack } from '../agents/researcher.ts';
import type { Draft, Lang } from '../agents/writer.ts';
import { checkIssuePair, type PostFile } from './checks.ts';
import type { GitHub } from './github.ts';
import { buildPost, footer, modelsFor, perLanguage, prBody, runRecord, slugFor, withFooter, type TeamInfo } from './post.ts';

type Step = Extract<RunEvent, { type: 'step' }>;

export class PublishCheckFailed extends Error {
  constructor(readonly errors: string[]) {
    super(`content contract checks failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }
}

/** Issue numbers already taken: files on main plus any radar/NNN branch (e.g. last week's unmerged PR). */
export async function usedIssueNumbers(gh: GitHub, cfg: PipelineConfig): Promise<number[]> {
  const names = await gh.listDir(cfg.website_repo, 'src/content/radar/en', cfg.website_branch);
  const fromFiles = names.map((n) => /^(\d{3})-/.exec(n)?.[1]).filter(Boolean).map(Number);
  const fromBranches = (await gh.listBranches(cfg.website_repo, 'radar/')).map((b) => /^radar\/(\d{3})$/.exec(b)?.[1]).filter(Boolean).map(Number);
  return [...new Set([...fromFiles, ...fromBranches])];
}

export type PublishInput = {
  cfg: PipelineConfig;
  run: string;
  issue: number;
  date: string; // Friday
  started: string;
  drafts: Record<Lang, Draft>;
  pack: SourcePack;
  steps: Step[];
  team: TeamInfo;
  critic: { verdict: string; rounds: number; unresolved: string[] };
  dropped: { title: string; url: string; reason: string }[];
  interventionsJsonl: string;
  usedIssues: number[];
};

/** Plain code, no LLM: build the three files (+ interventions copy) and run the site's checks. */
export function buildFiles(input: PublishInput): { slug: string; files: PostFile[]; warnings: string[]; costTotal: number } {
  const slug = slugFor(input.issue, input.drafts.en.slug_topic);
  const totals = perLanguage(input.steps);
  const files: PostFile[] = [];
  for (const lang of ['pt', 'en'] as const) {
    const mine = totals[lang];
    const body = withFooter(lang, input.drafts[lang].body, footer(lang, input.team, mine, totals.total.ms));
    files.push({
      path: `src/content/radar/${lang}/${slug}.md`,
      content: buildPost({
        lang,
        draft: input.drafts[lang],
        issue: input.issue,
        date: input.date,
        run: input.run,
        sources: input.pack.sources,
        models: modelsFor(lang, input.steps),
        tokens: mine.tokens,
        cost: mine.cost,
        editor: input.cfg.editor,
        body,
      }),
    });
  }
  const { errors, warnings } = checkIssuePair(files, input.usedIssues);
  if (errors.length) throw new PublishCheckFailed(errors);

  const record = runRecord({
    run: input.run,
    issue: input.issue,
    slug,
    started: input.started,
    budget: input.cfg.spend_cap_usd,
    steps: input.steps,
    critic: input.critic,
    sources: input.pack.sources,
    failed: input.pack.failed,
    dropped: input.dropped,
  });
  files.push({ path: `radar-runs/${input.run}.json`, content: JSON.stringify(record, null, 2) + '\n' });
  if (input.interventionsJsonl.trim()) files.push({ path: 'radar-runs/interventions.jsonl', content: input.interventionsJsonl });
  return { slug, files, warnings, costTotal: totals.total.cost };
}

/** Branch radar/NNN from latest main, one commit, open the PR. Refuses anything that would touch main. */
export async function openRadarPR(gh: GitHub, input: PublishInput, built: ReturnType<typeof buildFiles>) {
  const nnn = String(input.issue).padStart(3, '0');
  const branch = `radar/${nnn}`;
  const base = input.cfg.website_branch;
  if (!/^radar\/\d{3}$/.test(branch) || branch === base || branch === 'main') throw new Error(`refusing to push to ${branch}`);
  if (await gh.branchSha(input.cfg.website_repo, branch)) throw new Error(`branch ${branch} already exists`);
  await gh.commitToNewBranch(input.cfg.website_repo, base, branch, built.files, `Radar #${nnn}: ${input.drafts.pt.title}\n\nRun ${input.run}, opened by the Radar Publisher.`);
  const pr = await gh.openPR(
    input.cfg.website_repo,
    branch,
    base,
    `Radar #${nnn}: ${input.drafts.pt.title}`,
    prBody({ critic: input.critic, cost: built.costTotal, budget: input.cfg.spend_cap_usd, sources: input.pack.sources, failed: input.pack.failed, warnings: built.warnings }),
  );
  return { branch, ...pr };
}

/** Contract: if the budget guard trips before the Writer, open a PR or an issue "Radar #NNN: skipped (budget)". We open an issue. */
export async function reportBudgetSkip(gh: GitHub, cfg: PipelineConfig, issue: number, run: string, spent: number, record: unknown) {
  const nnn = String(issue).padStart(3, '0');
  return gh.openIssue(
    cfg.website_repo,
    `Radar #${nnn}: skipped (budget)`,
    `The run ${run} stopped at the spend cap ($${spent.toFixed(4)} of $${cfg.spend_cap_usd.toFixed(2)}) before the Writer step. No post files.\n\n<details><summary>Run record</summary>\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n</details>`,
  );
}
