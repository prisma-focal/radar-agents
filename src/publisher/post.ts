import YAML from 'yaml';
import { displayModel } from '../config.ts';
import type { RunEvent } from '../state.ts';
import type { Source } from '../agents/researcher.ts';
import { HEADINGS, type Draft, type Lang } from '../agents/writer.ts';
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
  return words.join('-') || 'weekly';
}

export const slugFor = (issue: number, topic: string) => `${String(issue).padStart(3, '0')}-${sanitizeSlugTopic(topic)}`;

export type TeamInfo = { roles: Record<string, string>; feeds: number; sources: number; criticRounds: number };

/** Footer appended (by code, not the LLM) at the end of the "Behind the scenes" section. */
export function footer(lang: Lang, team: TeamInfo, mine: { tokens: number; cost: number }, totalMs: number): string {
  const m = (r: string) => displayModel(team.roles[r]);
  const minutes = Math.max(1, Math.round(totalMs / 60_000));
  const usd = `$${mine.cost.toFixed(2)}`;
  const tokens = mine.tokens.toLocaleString(lang === 'pt' ? 'pt-PT' : 'en-US');
  if (lang === 'pt') {
    return `*Feito pela equipa de agentes do Radar: o Scout (${m('scout')}) leu ${team.feeds} feeds, o Planner (${m('planner')}) escolheu os temas, o Researcher (${m('researcher')}) recolheu ${team.sources} fontes, o Writer (${m('writer')}) escreveu e o Critic (${m('critic')}) reviu em ${team.criticRounds} ${team.criticRounds === 1 ? 'ronda' : 'rondas'}. Esta versão: ${tokens} tokens, ${usd}. A edição inteira levou ${minutes} min de trabalho dos agentes. Revisto e aprovado por uma pessoa.*`;
  }
  return `*Made by the Radar agent team: the Scout (${m('scout')}) read ${team.feeds} feeds, the Planner (${m('planner')}) picked the topics, the Researcher (${m('researcher')}) gathered ${team.sources} sources, the Writer (${m('writer')}) drafted and the Critic (${m('critic')}) reviewed in ${team.criticRounds} ${team.criticRounds === 1 ? 'round' : 'rounds'}. This version: ${tokens} tokens, ${usd}. The whole issue took ${minutes} min of agent time. Reviewed and approved by a person.*`;
}

/** Put the footer at the end of the Behind-the-scenes section (adding the section if the Writer left it out). */
export function withFooter(lang: Lang, body: string, foot: string): string {
  const h = HEADINGS[lang].behind;
  const b = body.trimEnd();
  return b.includes(h) ? `${b}\n\n${foot}\n` : `${b}\n\n${h}\n\n${foot}\n`;
}

export function buildPost(args: {
  lang: Lang;
  draft: Draft;
  issue: number;
  date: string;
  run: string;
  sources: Source[];
  models: string[];
  tokens: number;
  cost: number;
  editor: string;
  body: string;
}): string {
  const fm: Frontmatter = {
    title: args.draft.title,
    tag: 'news',
    kind: 'issue',
    issue: args.issue,
    date: args.date,
    lang: args.lang,
    summary: args.draft.summary,
    models: args.models,
    tokens: args.tokens,
    cost: args.cost,
    editor: args.editor,
    draft: false,
    sources: args.sources.map((s) => ({ id: s.id, title: s.title, url: s.url, fetched: s.fetched })),
    run: args.run,
  };
  return `---\n${YAML.stringify(fm, { lineWidth: 0 })}---\n\n${args.body.trim()}\n`;
}

export function runRecord(args: {
  run: string;
  issue: number;
  slug: string;
  started: string;
  budget: number;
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
    started: args.started,
    finished: new Date().toISOString(),
    budget_usd: args.budget,
    total: { tokens: t.total.tokens, cost_usd: round4(t.total.cost) },
    agents: args.steps.map((s) => ({
      agent: s.agent,
      model: displayModel(s.model),
      tokens_in: s.tokens_in,
      tokens_out: s.tokens_out,
      cost_usd: round4(s.cost_usd),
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
  cost: number;
  budget: number;
  sources: Source[];
  failed: { url: string; error: string }[];
  warnings: string[];
}): string {
  const lines = [
    `**Critic:** ${args.critic.verdict} after ${args.critic.rounds} round(s)`,
    ...(args.critic.unresolved.length ? ['', 'Unresolved notes:', ...args.critic.unresolved.map((n) => `- ${n}`)] : []),
    '',
    `**Cost:** $${args.cost.toFixed(4)} of $${args.budget.toFixed(2)} budget`,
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
    '- [ ] Tone',
    '- [ ] PT-PT (not PT-BR)',
    '- [ ] Links work',
    '',
    '_Opened by the Radar Publisher on Monolith. Edit in this branch, then merge to publish._',
  ];
  return lines.join('\n');
}
