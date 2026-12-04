import type { Store } from './util/store.ts';
import { P, type RunEvent } from './state.ts';
import { log } from './util/log.ts';

export class SpendCapExceeded extends Error {
  constructor(
    readonly spent: number,
    readonly cap: number,
  ) {
    super(`spend cap hit: ${spent.toFixed(4)} USD spent, cap ${cap.toFixed(4)} USD (the EUR cap at the configured rate)`);
  }
}

export type StepUsage = {
  agent: string;
  model: string;
  lang: 'en' | 'pt' | null;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  cost_estimated?: boolean;
  ms: number;
  note?: string;
};

/**
 * One stage execution inside a run (ISO week). Every LLM step is appended to data/runs/<run>.jsonl,
 * and the spend cap covers the whole run (all stages that week), read back from that file.
 */
export class RunContext {
  readonly started = new Date();

  constructor(
    readonly store: Store,
    readonly run: string,
    readonly stage: string,
    readonly dryRun: boolean,
    readonly capUsd: number,
  ) {}

  private base() {
    return { ts: new Date().toISOString(), run: this.run, stage: this.stage, dry_run: this.dryRun };
  }

  events(): RunEvent[] {
    return this.store.readJsonl<RunEvent>(P.run(this.run));
  }

  steps() {
    return this.events().filter((e): e is Extract<RunEvent, { type: 'step' }> => e.type === 'step');
  }

  /** Spend so far in this run. Dry-run steps count only towards dry-run totals (they were real money too if keys were set). */
  spent(): number {
    return this.steps()
      .filter((s) => s.dry_run === this.dryRun)
      .reduce((a, s) => a + s.cost_usd, 0);
  }

  /** Call before each LLM step: refuse to start a step once the cap is reached. */
  assertBudget() {
    const spent = this.spent();
    if (spent >= this.capUsd) throw new SpendCapExceeded(spent, this.capUsd);
  }

  /** Record a step, then abort if the run is now over its cap. */
  recordStep(u: StepUsage) {
    this.store.appendJsonl(P.run(this.run), { type: 'step', ...this.base(), ...u } satisfies RunEvent);
    log.info('step', { run: this.run, stage: this.stage, ...u });
    const spent = this.spent();
    if (spent > this.capUsd) throw new SpendCapExceeded(spent, this.capUsd);
  }

  event(e: Omit<Extract<RunEvent, { type: 'stage_start' | 'stage_end' }>, 'ts' | 'run' | 'stage' | 'dry_run'>): void;
  event(e: Omit<Extract<RunEvent, { type: 'stage_fail' }>, 'ts' | 'run' | 'stage' | 'dry_run'>): void;
  event(e: Omit<Extract<RunEvent, { type: 'critic' }>, 'ts' | 'run' | 'stage' | 'dry_run'>): void;
  event(e: Record<string, unknown>) {
    this.store.appendJsonl(P.run(this.run), { ...this.base(), ...e });
  }
}
