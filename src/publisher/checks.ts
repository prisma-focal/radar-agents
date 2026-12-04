import YAML from 'yaml';
import { z } from 'zod';

/**
 * A copy of the website's build checks (src/content.config.ts + src/lib/radar-checks.ts in prisma-focal/website),
 * run by the Publisher before it opens a PR. Keep in sync when the site's rules change.
 *
 * `kind: article` (one short standalone article), `cost_eur` and the making-of fields (`team`, `agent_minutes`,
 * `critic_rounds`) are the contract for the short-article format; the site must accept them before a Radar PR can merge.
 */

export const TAGS = ['news', 'tools', 'productivity', 'numbers', 'behind-the-scenes', 'quarterly-radar'] as const;

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const source = z.object({
  id: z.string().regex(/^s[1-9]\d*$/),
  title: z.string().min(1),
  url: z.string().regex(/^https?:\/\/\S+$/),
  fetched: isoDay,
});

const teamMember = z.object({ role: z.string().min(1), model: z.string().min(1), note: z.string().optional() }).strict();

/** Kinds that carry a running number (`issue`) and the full disclosure. */
const NUMBERED = ['article'];

/** Articles are bite-sized. Counted exactly like the site: [sN] markers removed, whitespace-separated tokens. */
export const ARTICLE_WORDS = { min: 120, max: 250 };
export const siteWordCount = (body: string) => stripCode(body).replace(CITATION, '').split(/\s+/).filter(Boolean).length;

export const Frontmatter = z
  .object({
    title: z.string().min(1),
    tag: z.enum(TAGS),
    kind: z.enum(['article', 'essay']),
    issue: z.number().int().positive().optional(),
    date: isoDay,
    lang: z.enum(['pt', 'en']),
    summary: z.string().min(1),
    models: z.array(z.string().regex(/^[a-z0-9][a-z0-9._:/-]*$/, 'model ids are lower-case')),
    tokens: z.number().int().nonnegative(),
    cost_eur: z.number().nonnegative(), // EUR, per language version
    team: z.array(teamMember).optional(),
    agent_minutes: z.number().nonnegative().optional(),
    critic_rounds: z.number().int().nonnegative().optional(),
    run_note: z.string().optional(), // human-written, shown under the making-of table; the Publisher never sets it
    editor: z.string().default('Nuno'),
    draft: z.boolean().default(false),
    sources: z.array(source).default([]),
    run: z.string().regex(/^\d{4}-w\d{2}$/).optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    const fail = (message: string, path: string) => ctx.addIssue({ code: 'custom', message, path: [path] });
    if (NUMBERED.includes(d.kind)) {
      if (d.issue === undefined) fail(`kind: ${d.kind} needs an \`issue\` number`, 'issue');
      if (!d.run) fail(`kind: ${d.kind} needs a \`run\` id`, 'run');
      if (d.sources.length === 0) fail(`kind: ${d.kind} needs at least one source`, 'sources');
      if (!d.draft && d.models.length === 0) fail(`a published ${d.kind} must list the models that made it`, 'models');
    } else if (d.issue !== undefined) fail('only kind: article posts have an `issue` number', 'issue');
    const seen = new Set<string>();
    for (const s of d.sources) {
      if (seen.has(s.id)) fail(`duplicate source id ${s.id}`, 'sources');
      seen.add(s.id);
    }
  });
export type Frontmatter = z.infer<typeof Frontmatter>;

const ISSUE_SLUG = /^(\d{3})-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CITATION = /\[(s\d+)\]/g;
const SOURCES_HEADING = /^#{1,6}\s*(fontes|sources|referências|references)\s*$/im;
const stripCode = (md: string) => md.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');

/** Body-level citation problems: unknown [sN] ids and a Sources heading. */
export function citationProblems(body: string, ids: string[]): string[] {
  const b = stripCode(body);
  const known = new Set(ids);
  const cited = new Set([...b.matchAll(CITATION)].map((m) => m[1]));
  const out: string[] = [];
  const missing = [...cited].filter((id) => !known.has(id));
  if (missing.length) out.push(`cites ${missing.map((id) => `[${id}]`).join(' ')} but the source pack has no such id`);
  if (SOURCES_HEADING.test(b)) out.push('sources go in the frontmatter, not in a body heading');
  return out;
}

export function parsePost(content: string): { data: unknown; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(content);
  if (!m) throw new Error('no frontmatter block');
  return { data: YAML.parse(m[1]), body: m[2] };
}

export type PostFile = { path: string; content: string };

/**
 * Validate the new PT/EN pair the way the site build would.
 * `existingIssues` = running numbers already used on the website (per language they are the same set).
 */
export function checkIssuePair(files: PostFile[], existingIssues: number[] = []): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const parsed = new Map<string, { fm: Frontmatter; body: string; slug: string }>();

  for (const f of files) {
    const m = /^src\/content\/radar\/(pt|en)\/([^/]+)\.md$/.exec(f.path);
    if (!m) {
      errors.push(`${f.path}: not under src/content/radar/<lang>/`);
      continue;
    }
    const [, folder, slug] = m;
    let post;
    try {
      post = parsePost(f.content);
    } catch (e) {
      errors.push(`${f.path}: ${(e as Error).message}`);
      continue;
    }
    const r = Frontmatter.safeParse(post.data);
    if (!r.success) {
      for (const i of r.error.issues) errors.push(`${f.path}: ${i.path.join('.')}: ${i.message}`);
      continue;
    }
    const fm = r.data;
    if (fm.lang !== folder) errors.push(`${f.path}: lang is "${fm.lang}" but the file is in "${folder}"`);
    if (NUMBERED.includes(fm.kind)) {
      const s = ISSUE_SLUG.exec(slug);
      if (!s) errors.push(`${f.path}: ${fm.kind} slugs are NNN-short-topic, got "${slug}"`);
      else if (Number(s[1]) !== fm.issue) errors.push(`${f.path}: slug starts with ${s[1]} but issue is ${fm.issue}`);
      if (fm.issue !== undefined && existingIssues.includes(fm.issue)) errors.push(`${f.path}: issue ${fm.issue} is already used`);
    }
    for (const p of citationProblems(post.body, fm.sources.map((s) => s.id))) errors.push(`${f.path}: ${p}`);
    if (fm.kind === 'article') {
      const n = siteWordCount(post.body);
      if (n < ARTICLE_WORDS.min || n > ARTICLE_WORDS.max) errors.push(`${f.path}: articles are ${ARTICLE_WORDS.min}-${ARTICLE_WORDS.max} words, this one has ${n}`);
      if (/^#{1,6}\s/m.test(stripCode(post.body))) errors.push(`${f.path}: articles have no headings`);
    }
    const cited = new Set([...stripCode(post.body).matchAll(CITATION)].map((x) => x[1]));
    const unused = fm.sources.map((s) => s.id).filter((id) => !cited.has(id));
    if (unused.length) warnings.push(`${f.path}: sources ${unused.join(', ')} are never cited`);
    parsed.set(`${folder}/${slug}`, { fm, body: post.body, slug });
  }

  for (const [key, p] of parsed) {
    if (p.fm.draft || !key.startsWith('pt/')) continue;
    const twin = parsed.get(`en/${p.slug}`);
    if (!twin) {
      errors.push(`src/content/radar/${key}.md: no matching en/${p.slug}.md`);
      continue;
    }
    if (twin.fm.kind !== p.fm.kind) errors.push(`${key}: kind differs from its twin`);
    if (twin.fm.issue !== p.fm.issue) errors.push(`${key}: issue differs from its twin`);
    if (twin.fm.date !== p.fm.date) errors.push(`${key}: date differs from its twin`);
    if (twin.fm.draft) errors.push(`en/${p.slug}: twin is still a draft`);
  }
  if (![...parsed.keys()].some((k) => k.startsWith('en/'))) errors.push('the EN file is missing');
  if (![...parsed.keys()].some((k) => k.startsWith('pt/'))) errors.push('the PT file is missing');
  return { errors, warnings };
}
