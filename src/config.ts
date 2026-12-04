import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { z } from 'zod';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_DIR = process.env.RADAR_CONFIG_DIR ?? path.join(APP_ROOT, 'config');
export const DATA_DIR = process.env.RADAR_DATA_DIR ?? path.join(APP_ROOT, 'data');
export const FIXTURES_DIR = path.join(APP_ROOT, 'fixtures');

export const ROLES = ['scout', 'planner', 'researcher', 'writer', 'critic', 'reviser', 'secretary'] as const;
export type Role = (typeof ROLES)[number];

const modelId = z.string().regex(/^[a-z0-9][a-z0-9._:/~-]*$/, 'OpenRouter ids are lower-case, e.g. deepseek/deepseek-v4-pro');

export const ModelsConfig = z
  .object({
    roles: z.object(Object.fromEntries(ROLES.map((r) => [r, modelId])) as Record<Role, typeof modelId>),
    prices: z.record(z.string(), z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() })).default({}),
  })
  .superRefine((c, ctx) => {
    if (family(c.roles.writer) === family(c.roles.critic)) {
      ctx.addIssue({
        code: 'custom',
        path: ['roles', 'critic'],
        message: `writer (${c.roles.writer}) and critic (${c.roles.critic}) must be different model families`,
      });
    }
  });
export type ModelsConfig = z.infer<typeof ModelsConfig>;

/** Model family = the OpenRouter vendor prefix, with any "~" alias marker removed. */
export function family(id: string): string {
  return id.replace(/^~/, '').split('/')[0];
}

export const PipelineConfig = z.object({
  website_repo: z.string(),
  website_branch: z.string().default('main'),
  radar_agents_repo: z.string(),
  sources_path: z.string(),
  style_paths: z.object({ en: z.string(), pt: z.string() }),
  spend_cap_eur: z.number().positive(),
  eur_per_usd: z.number().positive(),
  auto_approve_hours: z.number().positive(),
  researcher_max_steps: z.number().int().positive(),
  queue: z.object({ target: z.number().int().positive(), max_new_per_plan: z.number().int().positive() }),
  articles: z.object({
    max_per_week: z.number().int().positive(),
    min_hours_between: z.number().nonnegative(),
    max_open_prs: z.number().int().positive(),
    words: z.object({ min: z.number().int().positive(), max: z.number().int().positive() }),
  }),
  scout: z.object({ max_items_per_feed: z.number().int(), max_age_days: z.number(), min_score: z.number() }),
  editor: z.string(),
  /** GitHub logins whose comments on a Radar PR the Reviser applies. */
  editor_github: z.array(z.string()).min(1),
  revise: z.object({ quiet_minutes: z.number().nonnegative(), max_comments: z.number().int().positive() }),
  editor_lessons: z.number().int().nonnegative(),
  timezone: z.string(),
});
export type PipelineConfig = z.infer<typeof PipelineConfig>;

const readYaml = (file: string) => YAML.parse(fs.readFileSync(path.join(CONFIG_DIR, file), 'utf8'));

export const loadModels = (raw: unknown = readYaml('models.yaml')) => ModelsConfig.parse(raw);

export function loadPipeline(raw: unknown = readYaml('pipeline.yaml')): PipelineConfig {
  const cfg = PipelineConfig.parse(raw);
  const cap = process.env.RADAR_SPEND_CAP_EUR;
  if (cap) cfg.spend_cap_eur = Number(cap);
  return cfg;
}

/** The weekly cap in USD, the currency OpenRouter bills in (the run ledger stays in USD). */
export const capUsd = (cfg: PipelineConfig) => cfg.spend_cap_eur / cfg.eur_per_usd;

/** USD → EUR at the configured rate, rounded to 4 decimals. */
export const toEur = (cfg: Pick<PipelineConfig, 'eur_per_usd'>, usd: number) => Math.round(usd * cfg.eur_per_usd * 10_000) / 10_000;

/** "€0.21" */
export const eur = (cfg: Pick<PipelineConfig, 'eur_per_usd'>, usd: number, digits = 2) => `€${(usd * cfg.eur_per_usd).toFixed(digits)}`;

/** Strip the vendor prefix for the post's `models:` list ("qwen/qwen4-max" → "qwen4-max"), as the contract examples show. */
export const displayModel = (id: string) => id.replace(/^~/, '').split('/').pop()!.toLowerCase();
