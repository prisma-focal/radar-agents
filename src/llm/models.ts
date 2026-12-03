import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import type { LanguageModel } from 'ai';
import type { ModelsConfig, Role } from '../config.ts';
import { fixtureModel } from './fixtures.ts';

/** Resolves a role to a model. Tests and fixture runs inject their own. */
export type ModelResolver = (role: Role) => { model: LanguageModel; id: string };

export function openRouterResolver(cfg: ModelsConfig, apiKey: string): ModelResolver {
  const openrouter = createOpenRouter({ apiKey, baseURL: process.env.OPENROUTER_BASE_URL || undefined, appName: 'radar-agents', compatibility: 'strict' } as Parameters<typeof createOpenRouter>[0]);
  return (role) => {
    const id = cfg.roles[role];
    return { id, model: openrouter.chat(id, { usage: { include: true } }) };
  };
}

export function fixtureResolver(cfg: ModelsConfig): ModelResolver {
  return (role) => ({ id: cfg.roles[role], model: fixtureModel(role, cfg.roles[role]) });
}

/**
 * Fixture mode = canned models + fixture feeds/pages, so a dry run works without API keys.
 * It is never allowed outside a dry run: fixture text must never reach a PR.
 */
export function resolveModels(cfg: ModelsConfig, opts: { dryRun: boolean; fixtures: boolean; apiKey?: string }) {
  if (opts.fixtures) {
    if (!opts.dryRun) throw new Error('fixture mode only works with --dry-run');
    return fixtureResolver(cfg);
  }
  if (!opts.apiKey) throw new Error('OPENROUTER_API_KEY is not set (use --dry-run without a key for fixture mode)');
  return openRouterResolver(cfg, opts.apiKey);
}
