import { capUsd, type ModelsConfig, type PipelineConfig } from '../config.ts';
import type { ModelResolver } from '../llm/models.ts';
import type { Deps } from '../llm/call.ts';
import type { GitHub } from '../publisher/github.ts';
import type { Fetcher } from '../agents/fetch.ts';
import { RunContext } from '../run.ts';
import type { Store } from '../util/store.ts';

/** Everything a stage needs; built by the CLI, faked by tests. */
export type StageEnv = {
  store: Store;
  cfg: PipelineConfig;
  modelsCfg: ModelsConfig;
  models: ModelResolver;
  /** Publisher token client (website repo). Undefined in fixture/dry runs without a token. */
  gh?: GitHub;
  fetcher: Fetcher;
  dryRun: boolean;
  fixtures: boolean;
  force: boolean;
  now: () => Date;
};

export function depsFor(env: StageEnv, run: string, stage: string): Deps {
  return { ctx: new RunContext(env.store, run, stage, env.dryRun, capUsd(env.cfg)), models: env.models, prices: env.modelsCfg.prices };
}
