import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import YAML from 'yaml';
import { CONFIG_DIR, FIXTURES_DIR, type PipelineConfig } from '../config.ts';
import type { GitHub } from '../publisher/github.ts';
import { log, errMsg } from '../util/log.ts';
import { htmlToText, type Fetcher } from '../agents/fetch.ts';

export type Feed = { name: string; url: string; category: string; max_items?: number };
export type FeedItem = { title: string; url: string; published?: string; summary: string; source: string };

/** Sources come from the website repo (the human-curated list). The Scout never edits it. */
export async function loadFeeds(cfg: PipelineConfig, gh: GitHub | undefined, fixtures: boolean): Promise<Feed[]> {
  let text: string | undefined;
  if (fixtures) text = fs.readFileSync(path.join(FIXTURES_DIR, 'sources.yaml'), 'utf8');
  else if (gh) {
    try {
      text = (await gh.getFile(cfg.website_repo, cfg.sources_path, cfg.website_branch))?.text;
    } catch (e) {
      log.warn('could not read sources.yaml from the website repo; using config/sources.yaml', { error: errMsg(e) });
    }
  }
  text ??= fs.readFileSync(path.join(CONFIG_DIR, 'sources.yaml'), 'utf8');
  const doc = YAML.parse(text) as Record<string, { name: string; url: string; max_items?: number }[] | null>;
  return Object.entries(doc).flatMap(([category, list]) => (list ?? []).map((f) => ({ ...f, category })));
}

export async function loadStyle(cfg: PipelineConfig, gh: GitHub | undefined, fixtures: boolean): Promise<Record<'en' | 'pt', string>> {
  const out = {} as Record<'en' | 'pt', string>;
  for (const lang of ['en', 'pt'] as const) {
    let t: string | undefined;
    if (gh && !fixtures) {
      try {
        t = (await gh.getFile(cfg.website_repo, cfg.style_paths[lang], cfg.website_branch))?.text;
      } catch (e) {
        log.warn('could not read style sample from website; using bundled copy', { lang, error: errMsg(e) });
      }
    }
    t ??= fs.readFileSync(path.join(CONFIG_DIR, 'style', `sample.${lang}.md`), 'utf8');
    out[lang] = t.replace(/^---[\s\S]*?---\n/, '').trim();
  }
  return out;
}

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', textNodeName: '#text' });
const arr = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);
const txt = (x: unknown): string =>
  typeof x === 'string' ? x : typeof x === 'number' ? String(x) : x && typeof x === 'object' && '#text' in x ? String((x as { '#text': unknown })['#text']) : '';

/** RSS 2.0, RSS 1.0 (RDF) and Atom. */
export function parseFeed(xml: string, source: string): FeedItem[] {
  const doc = parser.parse(xml);
  const clean = (s: string) => htmlToText(s).text.slice(0, 600);
  if (doc.rss?.channel) {
    return arr(doc.rss.channel.item).map((i: Record<string, unknown>) => ({
      title: txt(i.title).trim(),
      url: txt(i.link).trim() || txt(i.guid).trim(),
      published: txt(i.pubDate) || txt(i['dc:date']) || undefined,
      summary: clean(txt(i.description)),
      source,
    }));
  }
  if (doc['rdf:RDF']) {
    return arr(doc['rdf:RDF'].item).map((i: Record<string, unknown>) => ({
      title: txt(i.title).trim(),
      url: txt(i.link).trim(),
      published: txt(i['dc:date']) || undefined,
      summary: clean(txt(i.description)),
      source,
    }));
  }
  if (doc.feed) {
    return arr(doc.feed.entry).map((e: Record<string, unknown>) => {
      const links = arr(e.link as Record<string, string> | Record<string, string>[]);
      const href = (links.find((l) => !l['@rel'] || l['@rel'] === 'alternate') ?? links[0])?.['@href'] ?? '';
      return {
        title: txt(e.title).trim(),
        url: href,
        published: txt(e.published) || txt(e.updated) || undefined,
        summary: clean(txt(e.summary) || txt(e.content)),
        source,
      };
    });
  }
  throw new Error('unrecognised feed format');
}

/** Feed fetcher: fixture:<path> reads from fixtures/, anything else over HTTP. */
export async function fetchFeed(feed: Feed): Promise<string> {
  if (feed.url.startsWith('fixture:')) return fs.readFileSync(path.join(FIXTURES_DIR, feed.url.slice(8)), 'utf8');
  const res = await fetch(feed.url, { signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'radar-agents/0.1 (+https://prismafocal.pt)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** In fixture mode, fetch_url serves pages from fixtures/pages/index.json instead of the network. */
export function fixtureFetcher(): Fetcher {
  const index = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'pages', 'index.json'), 'utf8')) as Record<string, string>;
  return async (url) => {
    const file = index[url];
    if (!file) return { url, status: 404, title: '', text: '' };
    const { title, text } = htmlToText(fs.readFileSync(path.join(FIXTURES_DIR, 'pages', file), 'utf8'));
    return { url, status: 200, title, text };
  };
}

/** Drop tracking parameters and the fragment; keep everything else as published. */
export function cleanUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|ref$|source$|fbclid|gclid)/.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return raw.trim();
  }
}

/** Normalised URL used as the dedupe key in data/ledger.json. */
export function urlKey(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|ref$|source$|fbclid|gclid)/.test(k)) u.searchParams.delete(k);
    return u.toString().replace(/\/$/, '');
  } catch {
    return raw.trim();
  }
}
