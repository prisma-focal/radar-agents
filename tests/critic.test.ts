import { describe, expect, it } from 'vitest';
import { codeProblems, wordCount, writeAndReview } from '../src/agents/critic.ts';
import { foreignScript, write, type Draft } from '../src/agents/writer.ts';
import type { Source } from '../src/agents/researcher.ts';
import type { Topic } from '../src/state.ts';
import { loadModels } from '../src/config.ts';
import { RunContext, SpendCapExceeded } from '../src/run.ts';
import { Store } from '../src/util/store.ts';
import { resolver, sequenceModel, tmpDir, modelsCfg } from './helpers.ts';

const sources: Source[] = [
  { id: 's1', title: 'A', url: 'https://a.example.com', fetched: '2026-12-01', status: 200, excerpt: 'Price fell to $0.50.' },
  { id: 's2', title: 'B', url: 'https://b.example.com', fetched: '2026-12-01', status: 200, excerpt: '61% use AI weekly.' },
];

const goodBody = (lang: 'en' | 'pt') =>
  lang === 'en'
    ? `Prices for reasoning models fell by half this month [s1]. ${'For a small team that means more room to test ideas before paying for them. '.repeat(6)}\n\nSixty-one percent of teams already use an assistant every week [s2]. ${'The question is no longer whether to try, but where it saves time. '.repeat(5)}`
    : `O preço dos modelos de raciocínio caiu para metade este mês [s1]. ${'Para uma equipa pequena, isto dá mais margem para testar ideias antes de pagar por elas. '.repeat(5)}\n\nSessenta e um por cento das equipas já usam um assistente todas as semanas [s2]. ${'A pergunta deixou de ser se vale a pena, e passou a ser onde poupa tempo. '.repeat(4)}`;
const draft = (lang: 'en' | 'pt', body = goodBody(lang)): Draft => ({ title: 'Title here', summary: 'A summary line.', slug_topic: 'one-two', body });

const words = { min: 120, max: 250 };
const topic: Topic = { id: 't1', title: 'Cheaper reasoning', angle: 'a', why: 'w', urls: [], tag: 'news', status: 'approved', order: 1, created: '2026-12-01T00:00:00Z' };
const input = { topic, notes: 'notes [s1]', sources, style: { en: 'style', pt: 'estilo' }, words };

function deps(critic: ReturnType<typeof sequenceModel>, cap = 2) {
  const ctx = new RunContext(new Store(tmpDir()), '2026-w49', 'draft', true, cap);
  return { ctx, models: resolver({ critic }), prices: modelsCfg.prices };
}

describe('critic: deterministic checks', () => {
  it('accepts a well-formed short article', () => {
    expect(codeProblems('en', draft('en'), sources, words)).toEqual([]);
    expect(codeProblems('pt', draft('pt'), sources, words)).toEqual([]);
  });
  it('flags citations to sources that were never fetched', () => {
    const p = codeProblems('en', draft('en', goodBody('en') + ' Extra claim [s9].'), sources, words);
    expect(p.join()).toMatch(/\[s9\]/);
  });
  it('enforces the length and refuses headings', () => {
    expect(codeProblems('en', draft('en', 'Too short [s1].'), sources, words).join()).toMatch(/must be 120-250 words/);
    expect(codeProblems('en', draft('en', goodBody('en') + ' word'.repeat(200)), sources, words).join()).toMatch(/must be 120-250 words/);
    expect(codeProblems('en', draft('en', '## This week\n\n' + goodBody('en')), sources, words).join()).toMatch(/no headings/);
    expect(wordCount('One two [s1] three.')).toBe(3);
    expect(wordCount('Claim [s1] .')).toBe(2); // counted like the site build
  });
  it('flags "real" used more than once', () => {
    expect(codeProblems('pt', draft('pt', goodBody('pt') + ' Um caso real.'), sources, words)).toEqual([]);
    expect(codeProblems('pt', draft('pt', goodBody('pt') + ' Um caso real, com custos reais.'), sources, words).join()).toMatch(/"real".*2 times/);
    expect(codeProblems('en', draft('en', goodBody('en') + ' A real case, really.'), sources, words).join()).toMatch(/at most once/);
  });
  it('flags CJK characters leaked into a draft', () => {
    const leaked = draft('pt', goodBody('pt').replace('este mês', 'quando pedes a um agente que审核 o trabalho de outro'));
    expect(foreignScript(leaked)[0]).toContain('审核');
    expect(codeProblems('pt', leaked, sources, words).join()).toMatch(/CJK.*审核/);
    expect(foreignScript(draft('pt', goodBody('pt') + ' Ação, ecrã, ficheiro — “ok”.'))).toEqual([]);
  });
  it('flags a Sources heading in the body', () => {
    expect(codeProblems('en', draft('en', goodBody('en') + '\n\n## Sources\n\n- x'), sources, words).join()).toMatch(/frontmatter/);
  });
});

describe('critic: review loop', () => {
  it('passes on the first round without a rewrite', async () => {
    const critic = sequenceModel([{ verdict: 'pass', notes: [] }]);
    const d = deps(critic);
    const out = await writeAndReview(d, input, () => {});
    // fixture writer output always has valid structure
    expect(out.status).toBe('pass');
    expect(out.rounds).toBe(1);
    expect(critic.doGenerateCalls.length).toBe(1);
    expect(d.ctx.steps().filter((s) => s.agent === 'writer').map((s) => s.lang)).toEqual(['pt', 'en']); // PT written first, not translated
  });

  it('allows exactly one rewrite after a fail, and passes notes to the writer', async () => {
    const critic = sequenceModel([{ verdict: 'fail', notes: ['[pt] uses "você" (PT-BR)'] }, { verdict: 'pass', notes: [] }]);
    const d = deps(critic);
    const verdicts: string[] = [];
    const out = await writeAndReview(d, input, (_, v) => verdicts.push(v.verdict));
    expect(out.status).toBe('pass');
    expect(out.rounds).toBe(2);
    expect(verdicts).toEqual(['fail', 'pass']);
    const writerSteps = d.ctx.steps().filter((s) => s.agent === 'writer');
    expect(writerSteps.map((s) => s.note)).toEqual(['draft', 'draft', 'rewrite', 'rewrite']);
  });

  it('kills the draft on the second fail, with no third round', async () => {
    const critic = sequenceModel([{ verdict: 'fail', notes: ['claim not in source'] }]);
    const d = deps(critic);
    const out = await writeAndReview(d, input);
    expect(out.status).toBe('killed');
    expect(critic.doGenerateCalls.length).toBe(2);
    expect(out.history.at(-1)!.notes).toContain('claim not in source');
  });

  it('fails a draft with broken citations even if the LLM critic says pass', async () => {
    const critic = sequenceModel([{ verdict: 'pass', notes: [] }]);
    const d = deps(critic);
    // no sources: every [sN] the fixture writer emits is unknown
    const out = await writeAndReview(d, { ...input, sources: [] });
    expect(out.status).toBe('killed');
    expect(out.history[0].verdict).toBe('fail');
  });

  it('stops at the spend cap', async () => {
    const critic = sequenceModel([{ verdict: 'pass', notes: [] }]);
    const d = deps(critic, 0.001);
    await expect(writeAndReview(d, input)).rejects.toBeInstanceOf(SpendCapExceeded);
  });
});

describe('model config', () => {
  it('refuses writer and critic from the same family', () => {
    const raw = { roles: { ...modelsCfg.roles, critic: 'qwen/qwen3.7-max' } };
    expect(() => loadModels(raw)).toThrow(/different model families/);
  });
});

describe('writer: foreign-script retry', () => {
  it('retries once when the draft contains CJK characters, then returns the clean draft', async () => {
    const leaked = draft('pt', goodBody('pt').replace('este mês', 'um agente que审核 o trabalho'));
    const clean = draft('pt', goodBody('pt'));
    const writer = sequenceModel([leaked, clean]);
    const ctx = new RunContext(new Store(tmpDir()), '2026-w49', 'draft', true, 2);
    const d = { ctx, models: resolver({ writer }), prices: modelsCfg.prices };
    const out = await write(d, 'pt', input);
    expect(out.body).toBe(clean.body);
    expect(writer.doGenerateCalls.length).toBe(2);
    expect(ctx.steps().filter((s) => s.agent === 'writer').map((s) => s.note)).toEqual(['draft', 'draft (retry: foreign script)']);
  });
  it('does not retry a clean draft', async () => {
    const writer = sequenceModel([draft('en', goodBody('en'))]);
    const ctx = new RunContext(new Store(tmpDir()), '2026-w49', 'draft', true, 2);
    await write({ ctx, models: resolver({ writer }), prices: modelsCfg.prices }, 'en', input);
    expect(writer.doGenerateCalls.length).toBe(1);
  });
});
