import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkIssuePair, parsePost } from '../src/publisher/checks.ts';
import { buildFiles, openRadarPR, PublishCheckFailed, type PublishInput } from '../src/publisher/publish.ts';
import { perLanguage, sanitizeSlugTopic } from '../src/publisher/post.ts';
import { GitHub } from '../src/publisher/github.ts';
import { SourcePack } from '../src/agents/researcher.ts';
import type { RunEvent, TopicsFile } from '../src/state.ts';
import { scout } from '../src/stages/scout.ts';
import { plan } from '../src/stages/plan.ts';
import { cadenceBlock, draft } from '../src/stages/draft.ts';
import { normalizeTopics, readTopics } from '../src/topics.ts';
import { SpendCapExceeded } from '../src/run.ts';
import { Store } from '../src/util/store.ts';
import { P } from '../src/state.ts';
import { fakeGitHub, makeEnv, modelsCfg, pipelineCfg, tmpDir } from './helpers.ts';

type Step = Extract<RunEvent, { type: 'step' }>;
const step = (agent: string, lang: 'en' | 'pt' | null, tokens: number, cost: number, model = 'deepseek/deepseek-v4-pro'): Step => ({
  type: 'step', ts: '', run: '2026-w49', stage: 'draft', agent, model, lang, tokens_in: tokens, tokens_out: 0, cost_usd: cost, ms: 60_000, dry_run: false,
});

function input(over: Partial<PublishInput> = {}): PublishInput {
  const pack = new SourcePack();
  pack.add({ url: 'https://a.example.com/x', title: 'Source A', text: 'a', status: 200 });
  pack.add({ url: 'https://b.example.com/y', title: 'Source B', text: 'b', status: 200 });
  const body = (lang: 'en' | 'pt') =>
    lang === 'en'
      ? `Prices fell by half [s1]. ${'A small team can now test more ideas before paying for them. '.repeat(11)}\n\nMost teams already use an assistant [s2]. Try it on one task.`
      : `Os preços caíram para metade [s1]. ${'Uma equipa pequena pode agora testar mais ideias antes de pagar por elas. '.repeat(10)}\n\nA maioria das equipas já usa um assistente [s2]. Experimenta numa tarefa.`;
  return {
    cfg: pipelineCfg,
    run: '2026-w49',
    issue: 3,
    date: '2026-12-03',
    tag: 'numbers',
    topic: 't7',
    started: '2026-12-01T12:00:00Z',
    drafts: {
      en: { title: 'Cheaper models, same work', summary: 'One line.', slug_topic: 'Cheaper Models!', body: body('en') },
      pt: { title: 'Modelos mais baratos', summary: 'Uma linha.', slug_topic: 'ignored', body: body('pt') },
    },
    pack,
    steps: [step('scout', null, 1000, 0.01, 'deepseek/deepseek-v4.1-flash'), step('writer', 'en', 3001, 0.1, 'qwen/qwen4-max'), step('writer', 'pt', 2000, 0.08, 'qwen/qwen4-max'), step('critic', null, 501, 0.02)],
    team: { roles: modelsCfg.roles, feeds: 15, sources: 2, criticRounds: 1 },
    critic: { verdict: 'pass', rounds: 1, unresolved: [] },
    dropped: [],
    interventionsJsonl: '{"what":"pipeline paused"}\n',
    usedIssues: [1, 2],
    ...over,
  };
}

describe('publisher: files', () => {
  it('builds a PT/EN article pair + run record that pass the content-contract checks', () => {
    const built = buildFiles(input());
    expect(built.slug).toBe('003-cheaper-models');
    expect(built.files.map((f) => f.path)).toEqual([
      'src/content/radar/pt/003-cheaper-models.md',
      'src/content/radar/en/003-cheaper-models.md',
      'radar-runs/003-cheaper-models.json',
      'radar-runs/interventions.jsonl',
    ]);
    const en = parsePost(built.files[1].content);
    expect(en.data).toMatchObject({ kind: 'article', issue: 3, lang: 'en', tag: 'numbers', draft: false, run: '2026-w49', date: '2026-12-03', editor: 'Nuno', critic_rounds: 1, agent_minutes: 4 });
    expect((en.data as any).models).toEqual(['deepseek-v4.1-flash', 'qwen4-max', 'deepseek-v4-pro']);
    expect((en.data as any).sources.map((s: any) => s.id)).toEqual(['s1', 's2']);
    expect(en.data).not.toHaveProperty('cost');
  });

  it('discloses cost in euros and the making-of team per language', () => {
    const built = buildFiles(input());
    const pt = parsePost(built.files[0].content).data as any;
    const usdPt = perLanguage(input().steps).pt.cost;
    expect(pt.cost_eur).toBeCloseTo(usdPt * pipelineCfg.eur_per_usd, 4);
    expect(pt.team.map((m: any) => m.role)).toEqual(['scout', 'planner', 'researcher', 'writer', 'critic']);
    expect(pt.team[0]).toEqual({ role: 'scout', model: 'deepseek-v4.1-flash', note: 'leu 15 feeds' });
    expect(pt.team[4].note).toBe('reviu em 1 ronda');
    const en = parsePost(built.files[1].content).data as any;
    expect(en.team[2].note).toBe('gathered 2 sources');
    // no prose footer or "behind the scenes" in the body any more
    expect(built.files[0].content).not.toMatch(/bastidores|\$\d/i);
    const record = JSON.parse(built.files[2].content);
    expect(record).toMatchObject({ topic: 't7', budget_eur: pipelineCfg.spend_cap_eur, eur_per_usd: pipelineCfg.eur_per_usd });
    expect(record.total.cost_eur).toBeCloseTo(record.total.cost_usd * pipelineCfg.eur_per_usd, 4);
  });

  it('splits shared work 50/50 and the two versions add up to the total', () => {
    const t = perLanguage(input().steps);
    expect(t.en.tokens + t.pt.tokens).toBe(t.total.tokens);
    expect(t.en.tokens).toBe(Math.floor(3001 + 750.5));
    expect(t.en.cost).toBeCloseTo(0.1 + 0.015, 4);
  });

  it('refuses to build when a citation has no source', () => {
    const i = input();
    i.drafts.en.body += '\n\nOne more claim [s7].';
    expect(() => buildFiles(i)).toThrow(PublishCheckFailed);
  });

  it('refuses a running number already used on the site', () => {
    expect(() => buildFiles(input({ usedIssues: [3] }))).toThrow(/already used/);
  });

  it('mirrors the site rules: any day for an article, lang folder, twin, Sources heading, tag', () => {
    const files = buildFiles(input()).files.slice(0, 2);
    const mutate = (i: number, from: string | RegExp, to: string) => files.map((f, j) => (j === i ? { ...f, content: f.content.replace(from, to) } : f));
    expect(checkIssuePair(files).errors).toEqual([]); // 2026-12-03 is a Thursday: fine for an article
    expect(checkIssuePair(mutate(0, 'date: 2026-12-03', 'date: 2026-12-02')).errors.join()).toMatch(/date differs/);
    expect(checkIssuePair(mutate(0, 'lang: pt', 'lang: en')).errors.join()).toMatch(/lang is "en"/);
    expect(checkIssuePair([files[0]]).errors.join()).toMatch(/no matching en/);
    expect(checkIssuePair(mutate(1, 'Try it on one task.', 'Try it.\n\n## Sources\n')).errors.join()).toMatch(/frontmatter/);
    expect(checkIssuePair(mutate(1, 'tag: numbers', 'tag: hype')).errors.join()).toMatch(/tag/);
    expect(checkIssuePair(mutate(1, /cost_eur: [\d.]+/, 'cost: 0.1')).errors.join()).toMatch(/cost/);
    expect(checkIssuePair(mutate(1, 'Try it on one task.', 'Try it.' + ' More words.'.repeat(70))).errors.join()).toMatch(/120-250 words/);
    expect(checkIssuePair(mutate(1, 'Most teams', '### Heading\n\nMost teams')).errors.join()).toMatch(/no headings/);
  });

  it('sanitises the slug topic', () => {
    expect(sanitizeSlugTopic('Café: AI Agents & You — 2026 edition!')).toBe('cafe-ai-agents-you-2026');
  });
});

describe('publisher: GitHub', () => {
  it('commits to a new radar/NNN branch from main and opens a PR; never writes main', async () => {
    const gh = fakeGitHub();
    const i = input();
    const res = await openRadarPR(new GitHub('t', gh.fetchImpl), i, buildFiles(i));
    expect(res).toMatchObject({ branch: 'radar/003', number: 42 });
    const writes = gh.calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => `${c.method} ${c.path.replace('/repos/prisma-focal/website', '')}`)).toEqual([
      'POST /git/trees',
      'POST /git/commits',
      'POST /git/refs',
      'POST /pulls',
    ]);
    expect(writes[2].body.ref).toBe('refs/heads/radar/003');
    expect(writes[3].body).toMatchObject({ head: 'radar/003', base: 'main', title: 'Radar #003: Modelos mais baratos' });
    expect(writes[3].body.body).toContain('- [ ] PT-PT reads natively');
    expect(writes[3].body.body).toMatch(/\*\*Cost:\*\* €/);
    expect(gh.calls.some((c) => c.method !== 'GET' && /heads\/main/.test(c.path + JSON.stringify(c.body ?? '')))).toBe(false);
  });

  it('refuses when the branch already exists', async () => {
    const gh = fakeGitHub({ existingBranches: ['radar/003'] });
    const i = input();
    await expect(openRadarPR(new GitHub('t', gh.fetchImpl), i, buildFiles(i))).rejects.toThrow(/already exists/);
    expect(gh.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });
});

describe('publisher: draft stage end to end (fixtures)', () => {
  async function planned(over = {}) {
    const env = makeEnv(over);
    await scout(env);
    await plan(env);
    return env;
  }

  it('dry run writes one article locally and never calls GitHub write endpoints', async () => {
    const gh = fakeGitHub({ existingIssues: ['001-why-agents.md', 'porque-agentes.md'] });
    const env = await planned({ gh: new GitHub('t', gh.fetchImpl) });
    const res = await draft(env);
    expect(res.status).toBe('dry-run');
    if (res.status !== 'dry-run') return;
    expect(res.topic).toBe('t1');
    expect(res.files[0]).toMatch(/^src\/content\/radar\/pt\/002-/);
    expect(fs.existsSync(path.join(res.dir, res.files[0]))).toBe(true);
    expect(gh.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('real run waits for approval inside the 24h window, then auto-approves and opens one PR per article', async () => {
    const gh = fakeGitHub();
    let now = new Date('2026-12-01T12:00:00Z');
    const env = await planned({ dryRun: false, gh: new GitHub('t', gh.fetchImpl), now: () => now });
    expect(readTopics(env.store).topics.map((t) => t.id)).toEqual(['t1', 't2', 't3']); // queue.max_new_per_plan
    now = new Date('2026-12-02T06:00:00Z'); // 18h later
    expect((await draft(env)).status).toBe('waiting');
    now = new Date('2026-12-02T12:30:00Z'); // 24.5h later
    const res = await draft(env);
    expect(res).toMatchObject({ status: 'pr', topic: 't1', branch: 'radar/001' });
    const decisions = env.store.readJsonl<{ decision: string; source: string }>(P.decisions);
    expect(decisions[0]).toMatchObject({ source: 'pipeline' });
    expect(decisions[0].decision).toMatch(/Auto-approved t1, t2, t3/);
    const notes = env.store.readJsonl<{ kind: string; text: string }>(P.notifications);
    expect(notes.map((n) => n.kind)).toEqual(['topics_ready', 'pr_opened']);
    expect(notes[1].text).toMatch(/Cost €/);
    const t1 = readTopics(env.store).topics[0];
    expect(t1).toMatchObject({ draft_status: 'pr', issue: 1, pr: 'https://github.com/prisma-focal/website/pull/42' });
    // pacing: the next topic waits for the minimum gap, then goes
    const again = await draft(env);
    expect(again).toMatchObject({ status: 'skipped' });
    if (again.status === 'skipped') expect(again.reason).toMatch(/minimum gap/);
    now = new Date('2026-12-03T10:00:00Z');
    expect(await draft(env)).toMatchObject({ status: 'pr', topic: 't2' });
  });

  it('pacing limits: minimum gap, weekly maximum and open PRs', async () => {
    const env = makeEnv({ dryRun: false });
    const base = { angle: 'a', why: 'w', urls: [], tag: 'news' as const, order: 1 };
    const t: TopicsFile = {
      next_id: 9,
      topics: [1, 2, 3, 4, 5].map((n) => ({ ...base, id: `t${n}`, title: `T${n}`, status: 'approved' as const, created: '2026-11-30T08:00:00Z', draft_status: 'pr' as const, attempted: `2026-11-30T0${n}:00:00Z` })),
    };
    expect(await cadenceBlock(env, t)).toMatch(/5 articles already this week/);
    expect(await cadenceBlock({ ...env, now: () => new Date('2026-11-30T10:00:00Z') }, t)).toMatch(/minimum gap/);
    const gh = fakeGitHub();
    const withPRs = { ...env, now: () => new Date('2026-12-08T12:00:00Z'), gh: new GitHub('t', gh.fetchImpl) };
    expect(await cadenceBlock(withPRs, t)).toBeUndefined();
    const busy = fakeGitHub({ openPRs: ['radar/006', 'radar/007', 'feature/x'] });
    expect(await cadenceBlock({ ...withPRs, gh: new GitHub('t', busy.fetchImpl) }, t)).toMatch(/2 Radar PRs are waiting/);
  });

  it('the planner tops the queue up to its target and no further', async () => {
    const env = await planned();
    expect(readTopics(env.store).topics).toHaveLength(3);
    const second = await plan(env);
    expect(second).toMatchObject({ added: 1, open: 4 }); // target 4
    expect(await plan(env)).toMatchObject({ skipped: true });
    const ids = readTopics(env.store).topics.map((t) => t.id);
    expect(ids).toEqual(['t1', 't2', 't3', 't4']);
  });

  it('spend cap before the Writer: stops, logs a decision, opens a "skipped (budget)" issue', async () => {
    const gh = fakeGitHub();
    let now = new Date('2026-12-01T12:00:00Z');
    const env = await planned({ dryRun: false, gh: new GitHub('t', gh.fetchImpl), now: () => now });
    now = new Date('2026-12-02T13:00:00Z');
    env.cfg.spend_cap_eur = 0.008; // scout+plan already spent ~0.005 EUR; the first researcher steps cross it
    await expect(draft(env)).rejects.toBeInstanceOf(SpendCapExceeded);
    const issue = gh.calls.find((c) => c.method === 'POST' && c.path.endsWith('/issues'));
    expect(issue?.body.title).toBe('Radar #001: skipped (budget)');
    expect(issue?.body.body).toMatch(/€/);
    expect(gh.calls.some((c) => c.path.endsWith('/pulls') && c.method === 'POST')).toBe(false);
    expect(env.store.readJsonl<{ decision: string }>(P.decisions).at(-1)!.decision).toMatch(/Spend-cap stop.*€/);
    expect(readTopics(env.store).topics[0].draft_status).toBe('failed');
  });

  it('dry-run overlay never touches real state', async () => {
    const root = tmpDir();
    const real = new Store(root);
    real.writeJson(P.ledger, { seen: {} });
    const env = makeEnv({ store: new Store(root, { overlay: path.join(root, 'dry-run') }) });
    await scout(env);
    expect(real.readJson(P.ledger, null)).toEqual({ seen: {} });
    expect(fs.existsSync(path.join(root, 'dry-run', P.ledger))).toBe(true);
  });
});

describe('topics: the old weekly file is converted', () => {
  it('turns a weekly topics.json (with tip) into the rolling queue', () => {
    const q = normalizeTopics({
      run: '2026-w49',
      created: '2026-11-30T11:00:00Z',
      drafted: false,
      tip: { title: 'Tip', idea: 'Do this', status: 'approved' },
      topics: [{ id: 't1', title: 'A', angle: 'a', why: 'w', urls: [], status: 'pending', order: 1 }],
    });
    expect(q.next_id).toBe(3);
    expect(q.topics.map((t) => [t.id, t.tag, t.status, t.draft_status])).toEqual([
      ['t1', 'news', 'pending', undefined],
      ['t2', 'productivity', 'approved', undefined],
    ]);
    const done = normalizeTopics({ run: 'x', created: '2026-11-30T11:00:00Z', drafted: true, topics: [{ id: 't1', title: 'A', angle: 'a', why: 'w', urls: [], status: 'approved', order: 1 }] });
    expect(done.topics[0].draft_status).toBe('pr');
  });
});
