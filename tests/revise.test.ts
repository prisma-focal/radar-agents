import { describe, expect, it } from 'vitest';
import { GitHub } from '../src/publisher/github.ts';
import { parsePost } from '../src/publisher/checks.ts';
import { buildFiles } from '../src/publisher/publish.ts';
import { SourcePack } from '../src/agents/researcher.ts';
import { writerSystem } from '../src/agents/writer.ts';
import { BOT_MARK, editorLessons, pendingComments, revise } from '../src/stages/revise.ts';
import { P } from '../src/state.ts';
import { makeEnv, modelsCfg, pipelineCfg, resolver, sequenceModel } from './helpers.ts';

const words = (lang: 'pt' | 'en') =>
  lang === 'pt'
    ? `O preço dos modelos caiu para metade [s1]. ${'Uma equipa pequena pode agora testar mais ideias antes de pagar por elas. '.repeat(10)}\n\nCompara qualidade e tempo, é aí que se ganha margem [s1].`
    : `Model prices fell by half [s1]. ${'A small team can now test more ideas before paying for them. '.repeat(11)}\n\nCompare quality and time [s1].`;

/** The article files as the Publisher wrote them, for PR radar/003. */
function articleFiles() {
  const pack = new SourcePack();
  pack.add({ url: 'https://a.example.com/x', title: 'Source A', text: 'Prices fell by half.', status: 200 });
  const built = buildFiles({
    cfg: pipelineCfg,
    run: '2026-w49',
    issue: 3,
    date: '2026-12-03',
    tag: 'news',
    topic: 't7',
    started: '2026-12-01T12:00:00Z',
    drafts: {
      en: { title: 'Cheaper models', summary: 'One short line.', slug_topic: 'cheaper-models', body: words('en') },
      pt: { title: 'Modelos mais baratos', summary: 'Uma linha curta.', slug_topic: 'x', body: words('pt') },
    },
    pack,
    steps: (['pt', 'en'] as const).map((lang) => ({ type: 'step' as const, ts: '', run: '2026-w49', stage: 'draft', agent: 'writer', model: 'qwen/qwen4-max', lang, tokens_in: 1000, tokens_out: 0, cost_usd: 0.01, ms: 60_000, dry_run: false })),
    team: { roles: modelsCfg.roles, feeds: 3, sources: 1, criticRounds: 1 },
    critic: { verdict: 'pass', rounds: 1, unresolved: [] },
    dropped: [],
    interventionsJsonl: '',
    usedIssues: [],
  });
  return Object.fromEntries(built.files.slice(0, 2).map((f) => [f.path, f.content]));
}

type Comment = { id: number; body: string; user: { login: string }; created_at: string; path?: string; diff_hunk?: string; line?: number };

function fakeSite(opts: { inline?: Comment[]; general?: Comment[] } = {}) {
  const files = articleFiles();
  const calls: { method: string; path: string; body?: any }[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const p = url.replace('https://api.github.com/repos/prisma-focal/website', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: p, body });
    if (method === 'GET' && p.startsWith('/pulls?state=open')) return json(200, [{ number: 15, title: 'Radar #003: Modelos mais baratos', html_url: 'https://x/15', head: { ref: 'radar/003' } }, { number: 9, title: 'Other', html_url: '', head: { ref: 'feature/x' } }]);
    if (method === 'GET' && p.startsWith('/pulls/15/comments')) return json(200, opts.inline ?? []);
    if (method === 'GET' && p.startsWith('/issues/15/comments')) return json(200, opts.general ?? []);
    if (method === 'GET' && p.startsWith('/pulls/15/files')) return json(200, [...Object.keys(files), 'radar-runs/003-cheaper-models.json'].map((filename) => ({ filename, status: 'added' })));
    if (method === 'GET' && p.startsWith('/contents/')) {
      const path = decodeURIComponent(p.slice('/contents/'.length).split('?')[0]);
      return files[path] ? json(200, { content: Buffer.from(files[path]).toString('base64'), sha: 's' }) : json(404, {});
    }
    if (method === 'GET' && p === '/git/ref/heads/radar/003') return json(200, { object: { sha: 'head' } });
    if (method === 'GET' && p.startsWith('/git/commits/')) return json(200, { tree: { sha: 't' } });
    if (method === 'POST' && p === '/git/trees') return json(201, { sha: 'tree2' });
    if (method === 'POST' && p === '/git/commits') return json(201, { sha: 'abcdef1234' });
    if (method === 'PATCH' && p === '/git/refs/heads/radar/003') return json(200, {});
    if (method === 'POST' && p.includes('/replies')) return json(201, { id: 1 });
    if (method === 'POST' && p === '/issues/15/comments') return json(201, { id: 2 });
    return json(500, { message: `unexpected ${method} ${p}` });
  };
  return { calls, gh: new GitHub('t', fetchImpl), files };
}

const ptPath = 'src/content/radar/pt/003-cheaper-models.md';
const cut: Comment = {
  id: 101,
  body: 'corta a última frase, não tem lógica',
  user: { login: 'prisma-focal' },
  created_at: '2026-12-04T09:00:00Z',
  path: ptPath,
  diff_hunk: '@@ -0,0 +1,40 @@\n+Compara qualidade e tempo, é aí que se ganha margem [s1].',
};

function revised(pt: string, en: string) {
  return {
    pt: { title: 'Modelos mais baratos', summary: 'Uma linha curta.', body: pt },
    en: { title: 'Cheaper models', summary: 'One short line.', body: en },
    replies: [{ id: 101, reply: 'Feito: cortei a última frase.' }],
  };
}

describe('reviser', () => {
  it('ignores its own replies, other people and comments already handled', () => {
    const c = (id: number, body: string, login = 'prisma-focal') => ({ id, body, user: { login }, created_at: '', path: '', diff_hunk: '', line: null, original_line: null });
    const { inline } = pendingComments([c(1, 'corta isto'), c(2, `${BOT_MARK} Feito.`), c(3, 'nice', 'someone'), c(4, 'ok\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_'), c(5, 'já tratado')], [], ['prisma-focal'], new Set([5]));
    expect(inline.map((x) => x.id)).toEqual([1]);
  });

  it('waits until the editor has stopped commenting', async () => {
    const site = fakeSite({ inline: [cut] });
    const env = makeEnv({ dryRun: false, fixtures: false, gh: site.gh, now: () => new Date('2026-12-04T09:05:00Z') });
    expect((await revise(env)).prs).toEqual([{ pr: 15, status: 'waiting', comments: 1 }]);
    expect(site.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('applies the comments in one commit on the PR branch, replies, discloses its cost and keeps the lesson', async () => {
    const site = fakeSite({ inline: [cut] });
    const ptNew = words('pt').replace('\n\nCompara qualidade e tempo, é aí que se ganha margem [s1].', '');
    const reviser = sequenceModel([revised(ptNew, words('en'))]);
    const env = makeEnv({ dryRun: false, fixtures: false, gh: site.gh, models: resolver({ reviser }), now: () => new Date('2026-12-04T10:00:00Z') });
    const res = await revise(env);
    expect(res.prs).toEqual([{ pr: 15, status: 'revised', comments: 1, sha: 'abcdef1234' }]);

    const writes = site.calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /git/trees', 'POST /git/commits', 'PATCH /git/refs/heads/radar/003', 'POST /pulls/15/comments/101/replies']);
    expect(writes[2].body).toEqual({ sha: 'abcdef1234', force: false });
    expect(writes[3].body.body).toMatch(/^🤖 \*\*Radar Reviser:\*\* Feito: cortei a última frase\. \(abcdef1\)$/);

    const pt = writes[0].body.tree.find((t: any) => t.path === ptPath).content;
    expect(pt).not.toContain('ganha margem');
    const fm = parsePost(pt).data as any;
    const before = parsePost(site.files[ptPath]).data as any;
    expect(fm.tokens).toBeGreaterThan(before.tokens);
    expect(fm.cost_eur).toBeGreaterThan(before.cost_eur);
    expect(fm.team.at(-1)).toEqual({ role: 'reviser', model: 'qwen4-max', note: 'aplicou 1 comentário do editor' });

    // handled once: a second run does nothing
    expect((await revise(env)).prs).toEqual([]);
    // the lesson reaches the Writer
    const lessons = editorLessons(env, 12);
    expect(lessons[0]).toMatch(/On "Compara qualidade e tempo.*corta a última frase/);
    expect(writerSystem('pt', 'estilo', { min: 120, max: 250 }, lessons)).toContain("THE EDITOR'S PAST CORRECTIONS");
    expect(env.store.readJsonl<{ kind: string }>(P.notifications).map((n) => n.kind)).toEqual(['revised']);
  });

  it('retries once when the revision breaks the rules, then reports instead of committing', async () => {
    const site = fakeSite({ inline: [cut] });
    const reviser = sequenceModel([revised('Palavra curta. '.repeat(40) + '[s1]', words('en'))]);
    const env = makeEnv({ dryRun: false, fixtures: false, gh: site.gh, models: resolver({ reviser }), now: () => new Date('2026-12-04T10:00:00Z') });
    const res = await revise(env);
    expect(res.prs[0]).toMatchObject({ pr: 15, status: 'failed' });
    expect(reviser.doGenerateCalls.length).toBe(2);
    const writes = site.calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /issues/15/comments']);
    expect(writes[0].body.body).toMatch(/Nada foi alterado/);
  });

  it('dry run (fixtures) writes the revised files locally only', async () => {
    const site = fakeSite({ inline: [cut] });
    const env = makeEnv({ gh: site.gh, now: () => new Date('2026-12-04T10:00:00Z') });
    const res = await revise(env);
    expect(res.prs).toEqual([{ pr: 15, status: 'dry-run', comments: 1 }]);
    expect(site.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });
});
