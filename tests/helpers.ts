import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { loadModels, loadPipeline, type Role } from '../src/config.ts';
import { fixtureModel, textResult } from '../src/llm/fixtures.ts';
import type { ModelResolver } from '../src/llm/models.ts';
import { Store } from '../src/util/store.ts';
import { fixtureFetcher } from '../src/stages/inputs.ts';
import type { StageEnv } from '../src/stages/env.ts';
import { setQuiet } from '../src/util/log.ts';

setQuiet(true);

export const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'radar-test-'));

export const modelsCfg = loadModels();
export const pipelineCfg = loadPipeline();

/** Fixture models, with per-role overrides. */
export function resolver(overrides: Partial<Record<Role, MockLanguageModelV4>> = {}): ModelResolver {
  return (role) => ({ id: modelsCfg.roles[role], model: overrides[role] ?? fixtureModel(role, modelsCfg.roles[role]) });
}

/** A model that returns these JSON objects in order (last one repeats). */
export function sequenceModel(objects: unknown[]) {
  let i = 0;
  const m = new MockLanguageModelV4({
    doGenerate: async () => textResult(JSON.stringify(objects[Math.min(i++, objects.length - 1)])),
  });
  return m;
}

export function makeEnv(over: Partial<StageEnv> = {}): StageEnv {
  const root = tmpDir();
  return {
    store: new Store(root),
    cfg: { ...pipelineCfg },
    modelsCfg,
    models: resolver(),
    fetcher: fixtureFetcher(),
    dryRun: true,
    fixtures: true,
    force: false,
    now: () => new Date('2026-12-01T12:00:00Z'), // a Tuesday
    ...over,
  };
}

/** Fake GitHub API: records every call, answers the few endpoints the Publisher uses. */
export function fakeGitHub(opts: { existingIssues?: string[]; existingBranches?: string[]; openPRs?: string[] } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const p = url.replace('https://api.github.com', '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: p, body });
    if (method === 'GET' && p.includes('/contents/src/content/radar/en')) return json(200, (opts.existingIssues ?? []).map((name) => ({ name })));
    if (method === 'GET' && p.includes('/contents/')) return json(404, { message: 'Not Found' });
    if (method === 'GET' && p.includes('/git/matching-refs/heads/radar/')) return json(200, (opts.existingBranches ?? []).map((b) => ({ ref: `refs/heads/${b}` })));
    if (method === 'GET' && p.includes('/pulls?state=open')) return json(200, (opts.openPRs ?? []).map((ref, i) => ({ number: i + 1, head: { ref } })));
    if (method === 'GET' && p.endsWith('/git/ref/heads/main')) return json(200, { object: { sha: 'mainsha' } });
    if (method === 'GET' && p.includes('/git/ref/heads/')) {
      const b = p.split('/git/ref/heads/')[1];
      return (opts.existingBranches ?? []).includes(b) ? json(200, { object: { sha: 'x' } }) : json(404, {});
    }
    if (method === 'GET' && p.includes('/git/commits/')) return json(200, { tree: { sha: 'treesha' } });
    if (method === 'POST' && p.endsWith('/git/trees')) return json(201, { sha: 'newtree' });
    if (method === 'POST' && p.endsWith('/git/commits')) return json(201, { sha: 'newcommit' });
    if (method === 'POST' && p.endsWith('/git/refs')) return json(201, {});
    if (method === 'POST' && p.endsWith('/pulls')) return json(201, { number: 42, html_url: 'https://github.com/prisma-focal/website/pull/42' });
    if (method === 'POST' && p.endsWith('/issues')) return json(201, { number: 7, html_url: 'https://github.com/prisma-focal/website/issues/7' });
    return json(500, { message: `unexpected ${method} ${p}` });
  };
  return { calls, fetchImpl };
}
