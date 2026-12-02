import { MockLanguageModelV4 } from 'ai/test';
import type { Role } from '../config.ts';

/**
 * Canned models for fixture mode (dry runs without API keys) and tests.
 * They read the prompt the real code builds and answer deterministically, so every stage,
 * the tool loop, cost accounting and the Publisher's checks run exactly as in production.
 */

type DoGenerate = NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>['doGenerate'];
type GenerateFn = Extract<DoGenerate, (...a: never[]) => unknown>;
type CallOptions = Parameters<GenerateFn>[0];
type Result = Awaited<ReturnType<GenerateFn>>;

function promptText(opts: CallOptions): { system: string; user: string; hasToolResults: boolean } {
  let system = '';
  let user = '';
  let hasToolResults = false;
  for (const m of opts.prompt) {
    if (m.role === 'system') system += m.content + '\n';
    else if (m.role === 'user') for (const p of m.content) if (p.type === 'text') user += p.text + '\n';
    if (m.role === 'tool') hasToolResults = true;
  }
  return { system, user, hasToolResults };
}

function usage(tin: number, tout: number) {
  return {
    inputTokens: { total: tin, noCache: tin, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: tout, text: tout, reasoning: 0 },
  };
}

export function textResult(text: string, tin = 1200, tout = 400, costPerToken = 1e-6): Result {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: usage(tin, tout),
    warnings: [],
    providerMetadata: { openrouter: { usage: { promptTokens: tin, completionTokens: tout, totalTokens: tin + tout, cost: (tin + tout) * costPerToken } } },
  } as Result;
}

function toolCalls(calls: { name: string; input: unknown }[]): Result {
  return {
    content: calls.map((c, i) => ({ type: 'tool-call', toolCallId: `call_${i}_${Math.random().toString(36).slice(2, 8)}`, toolName: c.name, input: JSON.stringify(c.input) })),
    finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
    usage: usage(800, 60),
    warnings: [],
    providerMetadata: { openrouter: { usage: { promptTokens: 800, completionTokens: 60, totalTokens: 860, cost: 860e-6 } } },
  } as Result;
}

const kebab = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .split('-')
    .slice(0, 4)
    .join('-');

function scout(user: string): Result {
  const items = [...user.matchAll(/^(\d+)\. \[[^\]]+\] (.+)$/gm)];
  const scores = items.map(([, i, title]) => ({
    i: Number(i),
    score: /pric|cost|team|assistant|agent|productiv|survey|meeting|small business|benchmark/i.test(title) ? 8 : 4,
    reason: 'fixture score',
  }));
  return textResult(JSON.stringify({ scores, feed_suggestions: [] }), 2000, 300);
}

function planner(user: string): Result {
  const items = [...user.matchAll(/^(\d+)\. \(score [\d.]+\) \[[^\]]+\] (.+)$/gm)];
  const topics = items.slice(0, 5).map(([, i, title]) => ({
    title: title.slice(0, 80),
    angle: `What "${title.slice(0, 60)}" changes for a small team.`,
    why: 'It changes cost or time for normal teams this week.',
    candidate_ids: [Number(i)],
  }));
  return textResult(JSON.stringify({ topics, tip: { title: 'Ask for a one-line summary first', idea: 'Before reading a long report, ask your assistant for a one-line summary and three questions it leaves open. Then read only the parts that answer them.' } }), 3000, 500);
}

function researcher(user: string, hasToolResults: boolean): Result {
  if (!hasToolResults) {
    const urls = [...user.matchAll(/^- (https?:\/\/\S+)$/gm)].map((m) => m[1]).slice(0, 2);
    return toolCalls(urls.map((url) => ({ name: 'fetch_url', input: { url } })));
  }
  return textResult('Fixture research notes: the fetched page describes the change and its effect on teams [s1].', 5000, 200);
}

function writer(system: string, user: string): Result {
  const pt = system.includes('European Portuguese');
  const ids = [...new Set([...user.matchAll(/^\[(s\d+)\]/gm)].map((m) => m[1]))];
  const cite = (i: number) => `[${ids[i % Math.max(1, ids.length)] ?? 's1'}]`;
  const stories = [...user.matchAll(/^\d+\. (.+?) — /gm)].map((m) => m[1]).slice(0, 5);
  while (stories.length < 3) stories.push(pt ? 'Mais uma novidade' : 'One more update');
  const h = pt
    ? { week: 'Esta semana', numbers: 'Em números', tip: 'Dica da semana', behind: 'Nos bastidores' }
    : { week: 'This week', numbers: 'By the numbers', tip: 'Tip of the week', behind: 'Behind the scenes' };
  const s = pt
    ? {
        open: `Uma semana de mudanças pequenas mas úteis ${cite(0)}.\nO tema comum é simples: fazer mais com menos tempo.`,
        story: (i: number) => `Isto muda o custo de experimentar para uma equipa pequena ${cite(i)}.\nVale a pena testar antes de decidir.`,
        num: (i: number) => `- Um número que importa para a tua equipa ${cite(i)}.`,
        tip: 'Pede ao teu assistente um resumo de uma linha antes de leres um relatório longo. Depois lê só o que responde às tuas dúvidas.',
        behind: 'O Critic apanhou uma afirmação sem fonte e o Writer corrigiu-a.',
      }
    : {
        open: `A week of small but useful changes ${cite(0)}.\nThe common thread is simple: doing more in less time.`,
        story: (i: number) => `This changes the cost of trying things for a small team ${cite(i)}.\nWorth testing before deciding.`,
        num: (i: number) => `- A number that matters for your team ${cite(i)}.`,
        tip: 'Ask your assistant for a one-line summary before reading a long report. Then read only the parts that answer your questions.',
        behind: 'The Critic caught one unsourced claim and the Writer fixed it.',
      };
  const body = [
    s.open,
    '',
    `## ${h.week}`,
    '',
    ...stories.flatMap((t, i) => [`### ${t}`, '', s.story(i), '']),
    `## ${h.numbers}`,
    '',
    s.num(0),
    s.num(1),
    '',
    `## ${h.tip}`,
    '',
    s.tip,
    '',
    `## ${h.behind}`,
    '',
    s.behind,
  ].join('\n');
  return textResult(
    JSON.stringify({
      title: pt ? 'Radar: fazer mais com menos tempo' : 'Radar: doing more in less time',
      summary: pt ? 'As mudanças de IA desta semana que importam para equipas pequenas.' : 'This week’s AI changes that matter for small teams.',
      slug_topic: kebab(stories[0]) || 'weekly-roundup',
      body,
    }),
    9000,
    1400,
    3e-6,
  );
}

const critic = (): Result => textResult(JSON.stringify({ verdict: 'pass', notes: [] }), 9000, 80);

export function fixtureModel(role: Role, modelId: string) {
  return new MockLanguageModelV4({
    provider: 'fixture',
    modelId,
    doGenerate: async (opts: CallOptions) => {
      const { system, user, hasToolResults } = promptText(opts);
      switch (role) {
        case 'scout':
          return scout(user);
        case 'planner':
          return planner(user);
        case 'researcher':
          return researcher(user, hasToolResults);
        case 'writer':
          return writer(system, user);
        case 'critic':
          return critic();
        default:
          return textResult('Fixture mode: the secretary has no canned answers.');
      }
    },
  });
}
