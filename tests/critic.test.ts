import { describe, expect, it } from 'vitest';
import { codeProblems, writeAndReview } from '../src/agents/critic.ts';
import { foreignScript, write, type Draft } from '../src/agents/writer.ts';
import type { Source } from '../src/agents/researcher.ts';
import { loadModels } from '../src/config.ts';
import { RunContext, SpendCapExceeded } from '../src/run.ts';
import { Store } from '../src/util/store.ts';
import { resolver, sequenceModel, tmpDir, modelsCfg } from './helpers.ts';

const sources: Source[] = [
  { id: 's1', title: 'A', url: 'https://a.example.com', fetched: '2026-12-01', status: 200, excerpt: 'Price fell to $0.50.' },
  { id: 's2', title: 'B', url: 'https://b.example.com', fetched: '2026-12-01', status: 200, excerpt: '61% use AI weekly.' },
];

const goodBody = (lang: 'en' | 'pt') => {
  const h = lang === 'en' ? ['This week', 'By the numbers', 'Tip of the week'] : ['Esta semana', 'Em números', 'Dica da semana'];
  return `Opening line [s1].\n\n## ${h[0]}\n\n### One\n\nText [s1].\n\n### Two\n\nText [s2].\n\n### Three\n\nText [s1].\n\n## ${h[1]}\n\n- 61% [s2].\n\n## ${h[2]}\n\nTry this.`;
};
const draft = (lang: 'en' | 'pt', body = goodBody(lang)): Draft => ({ title: 'Title here', summary: 'A summary line.', slug_topic: 'one-two', body });

const input = { stories: [], tip: { title: 'tip', idea: 'idea' }, notes: [], sources, style: { en: 'style', pt: 'estilo' } };

function deps(critic: ReturnType<typeof sequenceModel>, cap = 2) {
  const ctx = new RunContext(new Store(tmpDir()), '2026-w49', 'draft', true, cap);
  return { ctx, models: resolver({ critic }), prices: modelsCfg.prices };
}

describe('critic: deterministic checks', () => {
  it('accepts a well-formed draft', () => {
    expect(codeProblems('en', draft('en'), sources)).toEqual([]);
    expect(codeProblems('pt', draft('pt'), sources)).toEqual([]);
  });
  it('flags citations to sources that were never fetched', () => {
    const p = codeProblems('en', draft('en', goodBody('en') + ' Extra claim [s9].'), sources);
    expect(p.join()).toMatch(/\[s9\]/);
  });
  it('flags missing sections, wrong order and story count', () => {
    expect(codeProblems('en', draft('en', 'No sections at all [s1].'), sources).join()).toMatch(/missing section "## This week"/);
    const swapped = goodBody('en').replace('## By the numbers', '## TMP').replace('## Tip of the week', '## By the numbers').replace('## TMP', '## Tip of the week');
    expect(codeProblems('en', draft('en', swapped), sources).join()).toMatch(/out of order/);
    const oneStory = goodBody('en').replace(/### Two[\s\S]*?(?=## By)/, '').replace('### Three', 'Three');
    expect(codeProblems('en', draft('en', oneStory), sources).join()).toMatch(/3-5 "###" stories/);
  });
  it('flags CJK characters leaked into a draft', () => {
    const leaked = draft('pt', goodBody('pt').replace('Try this.', 'quando pedes a um agente que审核 o trabalho de outro'));
    expect(foreignScript(leaked)[0]).toContain('审核');
    expect(codeProblems('pt', leaked, sources).join()).toMatch(/CJK.*审核/);
    expect(foreignScript(draft('pt', goodBody('pt') + ' Ação, ecrã, ficheiro — “ok”.'))).toEqual([]);
  });
  it('flags a Sources heading in the body', () => {
    expect(codeProblems('en', draft('en', goodBody('en') + '\n\n## Sources\n\n- x'), sources).join()).toMatch(/frontmatter/);
  });
});

describe('critic: review loop', () => {
  it('passes on the first round without a rewrite', async () => {
    const critic = sequenceModel([{ verdict: 'pass', notes: [] }]);
    const d = deps(critic);
    const out = await writeAndReview(d, { ...input, stories: [] }, () => {});
    // fixture writer output always has valid structure
    expect(out.status).toBe('pass');
    expect(out.rounds).toBe(1);
    expect(critic.doGenerateCalls.length).toBe(1);
    expect(d.ctx.steps().filter((s) => s.agent === 'writer').length).toBe(2); // en + pt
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

const pad = '\n\n' + 'Filler sentence for the schema minimum. '.repeat(6);

describe('writer: foreign-script retry', () => {
  it('retries once when the draft contains CJK characters, then returns the clean draft', async () => {
    const leaked = draft('pt', goodBody('pt').replace('Try this.', 'um agente que审核 o trabalho') + pad);
    const clean = draft('pt', goodBody('pt') + pad);
    const writer = sequenceModel([leaked, clean]);
    const ctx = new RunContext(new Store(tmpDir()), '2026-w49', 'draft', true, 2);
    const d = { ctx, models: resolver({ writer }), prices: modelsCfg.prices };
    const out = await write(d, 'pt', input);
    expect(out.body).toBe(clean.body);
    expect(writer.doGenerateCalls.length).toBe(2);
    expect(ctx.steps().filter((s) => s.agent === 'writer').map((s) => s.note)).toEqual(['draft', 'draft (retry: foreign script)']);
  });
  it('does not retry a clean draft', async () => {
    const writer = sequenceModel([draft('en', goodBody('en') + pad)]);
    const ctx = new RunContext(new Store(tmpDir()), '2026-w49', 'draft', true, 2);
    await write({ ctx, models: resolver({ writer }), prices: modelsCfg.prices }, 'en', input);
    expect(writer.doGenerateCalls.length).toBe(1);
  });
});
