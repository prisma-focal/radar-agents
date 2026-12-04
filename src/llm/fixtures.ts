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
  const max = Number(/Propose up to (\d+) topic/.exec(user)?.[1] ?? 3);
  const items = [...user.matchAll(/^(\d+)\. \(score [\d.]+\) \[[^\]]+\] (.+)$/gm)];
  const topics = items.slice(0, max).map(([, i, title]) => ({
    title: title.slice(0, 80),
    angle: `What "${title.slice(0, 60)}" changes for a small team.`,
    why: 'It changes cost or time for normal teams now.',
    tag: /survey|%|benchmark/i.test(title) ? 'numbers' : 'news',
    candidate_ids: [Number(i)],
  }));
  return textResult(JSON.stringify({ topics }), 3000, 500);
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
  const topic = /^TOPIC \[[a-z-]+\]: (.+)$/m.exec(user)?.[1] ?? 'An AI update';
  const body = pt
    ? [
        `Uma mudança pequena chegou esta manhã e pode poupar horas a uma equipa de cinco pessoas ${cite(0)}. O preço de experimentar desceu, e o esforço para começar também.`,
        `Para quem gere uma equipa pequena, a pergunta não é se a ferramenta é impressionante. É se tira trabalho repetido do teu dia sem criar outro trabalho a seguir ${cite(1)}. Os primeiros números dizem que sim, pelo menos em tarefas simples e bem delimitadas.`,
        'O risco continua lá. Um agente que erra em silêncio custa mais do que um que pede ajuda. Por isso, a regra mantém-se: deixar a máquina preparar, e uma pessoa decidir.',
        `Vale a pena testar durante uma semana numa tarefa que já conheces bem, medir o tempo antes e depois, e só então decidir se fica ${cite(0)}. Se não poupar pelo menos uma hora, não compensa a atenção que pede.`,
      ].join('\n\n')
    : [
        `A small change landed this morning and it could save a five-person team hours each week ${cite(0)}. Trying it costs less, and so does getting started.`,
        `For anyone running a small team, the question isn't whether the tool is impressive. It's whether it takes repeated work off your day without creating more work after ${cite(1)}. Early numbers say yes, at least for simple, well-bounded tasks.`,
        'The risk is still there. An agent that fails quietly costs more than one that asks for help. So the rule stays the same: let the machine prepare, and let a person decide.',
        `It's worth a one-week test on a task you already know well. Time it before and after, then decide whether it stays ${cite(0)}. If it doesn't save at least an hour, it isn't worth the attention it asks for.`,
      ].join('\n\n');
  return textResult(
    JSON.stringify({
      title: pt ? 'Menos uma hora de trabalho repetido por semana' : 'One less hour of repeated work a week',
      summary: pt ? `${topic.slice(0, 80)}: o que muda para uma equipa pequena.` : `${topic.slice(0, 80)}: what changes for a small team.`,
      slug_topic: kebab(topic) || 'ai-update',
      body,
    }),
    6000,
    500,
    3e-6,
  );
}

/** Echoes the articles back unchanged with a reply per comment (fixture mode only). */
function reviser(user: string): Result {
  const ids = [...user.matchAll(/^\[#(\d+)\]/gm)].map((m) => Number(m[1]));
  const block = (name: string) => user.split(`=== ${name}`)[1] ?? '';
  const art = (b: string) => ({
    title: /TITLE: (.*)/.exec(b)?.[1] ?? 'Title',
    summary: /SUMMARY: (.*)/.exec(b)?.[1] ?? 'Summary line.',
    body: (/BODY:\n([\s\S]*?)(?:\n\n=== |\n\nSOURCES:)/.exec(b)?.[1] ?? '').trim(),
  });
  return textResult(JSON.stringify({ pt: art(block('PORTUGUÊS')), en: art(block('ENGLISH')), replies: ids.map((id) => ({ id, reply: 'Feito (fixture).' })) }), 4000, 900);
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
        case 'reviser':
          return reviser(user);
        default:
          return textResult('Fixture mode: the secretary has no canned answers.');
      }
    },
  });
}
