import YAML from 'yaml';
import { z } from 'zod';

/**
 * A copy of the website's build checks (src/content.config.ts + src/lib/radar-checks.ts in prisma-focal/website),
 * run by the Publisher before it opens a PR. Keep in sync when the site's rules change.
 */

export const TAGS = ['news', 'tools', 'productivity', 'numbers', 'behind-the-scenes', 'quarterly-radar'] as const;

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');
const source = z.object({
  id: z.string().regex(/^s[1-9]\d*$/),
  title: z.string().min(1),
  url: z.string().regex(/^https?:\/\/\S+$/),
  fetched: isoDay,
});

export const Frontmatter = z
  .object({
    title: z.string().min(1),
    tag: z.enum(TAGS),
    kind: z.enum(['issue', 'essay']),
    issue: z.number().int().positive().optional(),
    date: isoDay,
    lang: z.enum(['pt', 'en']),
    summary: z.string().min(1),
    models: z.array(z.string().regex(/^[a-z0-9][a-z0-9._:/-]*$/, 'model ids are lower-case')),
    tokens: z.number().int().nonnegative(),
    cost: z.number().nonnegative(),
    editor: z.string().default('Nuno'),
    draft: z.boolean().default(false),
    sources: z.array(source).default([]),
    run: z.string().regex(/^\d{4}-w\d{2}$/).optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    const fail = (message: string, path: string) => ctx.addIssue({ code: 'custom', message, path: [path] });
    if (d.kind === 'issue') {
      if (d.issue === undefined) fail('kind: issue needs an `issue` number', 'issue');
      if (!d.run) fail('kind: issue needs a `run` id', 'run');
      if (d.sources.length === 0) fail('kind: issue needs at least one source', 'sources');
      if (new Date(`${d.date}T00:00:00Z`).getUTCDay() !== 5) fail('an issue’s date is the Friday it goes live', 'date');
      if (!d.draft && d.models.length === 0) fail('a published issue must list the models that made it', 'models');
    } else if (d.issue !== undefined) fail('only kind: issue posts have an `issue` number', 'issue');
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
 * `existingIssues` = issue numbers already used on the website (per language they are the same set).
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
    if (fm.kind === 'issue') {
      const s = ISSUE_SLUG.exec(slug);
      if (!s) errors.push(`${f.path}: issue slugs are NNN-short-topic, got "${slug}"`);
      else if (Number(s[1]) !== fm.issue) errors.push(`${f.path}: slug starts with ${s[1]} but issue is ${fm.issue}`);
      if (fm.issue !== undefined && existingIssues.includes(fm.issue)) errors.push(`${f.path}: issue ${fm.issue} is already used`);
    }
    for (const p of citationProblems(post.body, fm.sources.map((s) => s.id))) errors.push(`${f.path}: ${p}`);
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
