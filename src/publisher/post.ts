import YAML from 'yaml';
import { displayModel } from '../config.ts';
import type { RunEvent } from '../state.ts';
import type { Source } from '../agents/researcher.ts';
import type { Draft, Lang } from '../agents/writer.ts';
import type { ArticleTag } from '../state.ts';
import type { Frontmatter } from './checks.ts';

type Step = Extract<RunEvent, { type: 'step' }>;

/**
 * Per-language totals. Rule (contract: "pick one and keep it"): steps tagged with a language count
 * fully for it; shared steps (scout, planner, researcher, critic) are split 50/50.
 */
export function perLanguage(steps: Step[]) {
  const total = { tokens: 0, cost: 0, ms: 0 };
  const lang = { en: { tokens: 0, cost: 0 }, pt: { tokens: 0, cost: 0 } };
  for (const s of steps) {
    const tokens = s.tokens_in + s.tokens_out;
    total.tokens += tokens;
    total.cost += s.cost_usd;
    total.ms += s.ms;
    if (s.lang) {
      lang[s.lang].tokens += tokens;
      lang[s.lang].cost += s.cost_usd;
    } else {
      lang.en.tokens += tokens / 2;
      lang.pt.tokens += tokens / 2;
      lang.en.cost += s.cost_usd / 2;
      lang.pt.cost += s.cost_usd / 2;
    }
  }
  // Integer tokens that still add up to the total.
  const en = Math.floor(lang.en.tokens);
  return {
    total,
    en: { tokens: en, cost: round4(lang.en.cost) },
    pt: { tokens: total.tokens - en, cost: round4(lang.pt.cost) },
  };
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** Every model that worked on this language version (its own steps + shared steps). */
export function modelsFor(lang: Lang, steps: Step[]): string[] {
  return [...new Set(steps.filter((s) => s.lang === null || s.lang === lang).map((s) => displayModel(s.model)))];
}

export function sanitizeSlugTopic(raw: string): string {
  const words = raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\x00-\x7f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5);
  return words.join('-') || 'article';
}

export const slugFor = (issue: number, topic: string) => `${String(issue).padStart(3, '0')}-${sanitizeSlugTopic(topic)}`;

export type TeamInfo = { roles: Record<string, string>; feeds: number; sources: number; criticRounds: number };
export type TeamMember = { role: string; model: string; note: string };

/**
 * The making-of rows for the site's "how this was made" table (code, not LLM), in the post's language.
 * Tokens, cost and time come from the frontmatter totals; these rows say who did what.
 */
export function teamFor(lang: Lang, team: TeamInfo): TeamMember[] {
  const m = (r: string) => displayModel(team.roles[r]);
  const n = team.criticRounds;
  const notes =
    lang === 'pt'
      ? {
          scout: `leu ${team.feeds} feeds`,
          planner: 'escolheu o tema',
          researcher: `recolheu ${team.sources} ${team.sources === 1 ? 'fonte' : 'fontes'}`,
          writer: 'escreveu esta versão',
          critic: `reviu em ${n} ${n === 1 ? 'ronda' : 'rondas'}`,
        }
      : {
          scout: `read ${team.feeds} feeds`,
          planner: 'picked the topic',
          researcher: `gathered ${team.sources} ${team.sources === 1 ? 'source' : 'sources'}`,
          writer: 'wrote this version',
          critic: `reviewed in ${n} ${n === 1 ? 'round' : 'rounds'}`,
        };
  return (['scout', 'planner', 'researcher', 'writer', 'critic'] as const).map((role) => ({ role, model: m(role), note: notes[role] }));
}

export function buildPost(args: {
  lang: Lang;
  draft: Draft;
  tag: ArticleTag;
  issue: number;
  date: string;
  run: string;
  sources: Source[];
  models: string[];
  tokens: number;
  costEur: number;
  team: TeamMember[];
  agentMinutes: number;
  criticRounds: number;
  editor: string;
}): string {
  const fm: Frontmatter = {
    title: args.draft.title,
    tag: args.tag,
    kind: 'article',
    issue: args.issue,
    date: args.date,
    lang: args.lang,
    summary: args.draft.summary,
    models: args.models,
    tokens: args.tokens,
    cost_eur: args.costEur,
    team: args.team,
    agent_minutes: args.agentMinutes,
    critic_rounds: args.criticRounds,
    editor: args.editor,
    draft: false,
    sources: args.sources.map((s) => ({ id: s.id, title: s.title, url: s.url, fetched: s.fetched })),
    run: args.run,
  };
  return `---\n${YAML.stringify(fm, { lineWidth: 0 })}---\n\n${args.draft.body.trim()}\n`;
}

export function runRecord(args: {
  run: string;
  issue: number;
  slug: string;
  topic?: string;
  started: string;
  budgetEur: number;
  eurPerUsd: number;
  steps: Step[];
  critic: { verdict: string; rounds: number; unresolved: string[] };
  sources: Source[];
  failed: { url: string; error: string }[];
  dropped: { title: string; url: string; reason: string }[];
}) {
  const t = perLanguage(args.steps);
  return {
    run: args.run,
    issue: args.issue,
    slug: args.slug,
    topic: args.topic,
    started: args.started,
    finished: new Date().toISOString(),
    budget_eur: args.budgetEur,
    eur_per_usd: args.eurPerUsd,
    total: { tokens: t.total.tokens, cost_usd: round4(t.total.cost), cost_eur: round4(t.total.cost * args.eurPerUsd) },
    agents: args.steps.map((s) => ({
      agent: s.agent,
      model: displayModel(s.model),
      tokens_in: s.tokens_in,
      tokens_out: s.tokens_out,
      cost_usd: round4(s.cost_usd),
      stage: s.stage,
      seconds: Math.round(s.ms / 100) / 10,
      lang: s.lang,
    })),
    critic: args.critic,
    sources: [
      ...args.sources.map((s) => ({ id: s.id, url: s.url, status: s.status, fetched: s.fetched })),
      ...args.failed.map((f) => ({ id: null, url: f.url, status: f.error, fetched: null })),
    ],
    dropped_candidates: args.dropped,
    radar_changes: [],
  };
}

export function prBody(args: {
  critic: { verdict: string; rounds: number; unresolved: string[] };
  costEur: number;
  budgetEur: number;
  sources: Source[];
  failed: { url: string; error: string }[];
  warnings: string[];
}): string {
  const lines = [
    `**Critic:** ${args.critic.verdict} after ${args.critic.rounds} round(s)`,
    ...(args.critic.unresolved.length ? ['', 'Unresolved notes:', ...args.critic.unresolved.map((n) => `- ${n}`)] : []),
    '',
    `**Cost:** €${args.costEur.toFixed(4)} (weekly budget €${args.budgetEur.toFixed(2)})`,
    '',
    '**Sources**',
    '',
    '| id | status | url |',
    '| --- | --- | --- |',
    ...args.sources.map((s) => `| ${s.id} | ${s.status} | ${s.url} |`),
    ...args.failed.map((f) => `| – | ${f.error.replaceAll('|', '/')} | ${f.url} |`),
    ...(args.warnings.length ? ['', '**Check warnings**', ...args.warnings.map((w) => `- ${w}`)] : []),
    '',
    '**Review checklist**',
    '',
    '- [ ] Facts match sources',
    '- [ ] Tone and headline',
    '- [ ] PT-PT reads natively (not PT-BR, not a literal translation)',
    '- [ ] Links work',
    '',
    '_Opened by the Radar Publisher on Monolith. Edit in this branch, then merge to publish._',
  ];
  return lines.join('\n');
}
