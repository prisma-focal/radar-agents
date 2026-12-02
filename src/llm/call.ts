import '../util/log.ts';
import { generateObject, generateText, isStepCount, type LanguageModelUsage, type ToolSet } from 'ai';
import type { z } from 'zod';
import type { ModelsConfig, Role } from '../config.ts';
import { SpendCapExceeded, type RunContext } from '../run.ts';
import type { ModelResolver } from './models.ts';

type Meta = Record<string, Record<string, unknown>> | undefined;

export type Deps = { ctx: RunContext; models: ModelResolver; prices: ModelsConfig['prices'] };

/** OpenRouter puts the billed USD cost in providerMetadata.openrouter.usage.cost; fall back to the price table. */
export function stepCost(prices: ModelsConfig['prices'], modelId: string, usage: LanguageModelUsage, meta: Meta) {
  const c = (meta?.openrouter?.usage as { cost?: number } | undefined)?.cost;
  if (typeof c === 'number') return { cost: c, estimated: false };
  const p = prices[modelId];
  const cost = p ? ((usage.inputTokens ?? 0) * p.input + (usage.outputTokens ?? 0) * p.output) / 1e6 : 0;
  return { cost, estimated: true };
}

type Tally = { tin: number; tout: number; cost: number; estimated: boolean };
const emptyTally = (): Tally => ({ tin: 0, tout: 0, cost: 0, estimated: false });

function addStep(t: Tally, prices: Deps['prices'], modelId: string, usage: LanguageModelUsage, meta: Meta) {
  const { cost, estimated } = stepCost(prices, modelId, usage, meta);
  t.tin += usage.inputTokens ?? 0;
  t.tout += usage.outputTokens ?? 0;
  t.cost += cost;
  t.estimated ||= estimated;
}

function record(deps: Deps, role: Role, id: string, t: Tally, ms: number, lang: 'en' | 'pt' | null, note?: string) {
  deps.ctx.recordStep({
    agent: role,
    model: id,
    lang,
    tokens_in: t.tin,
    tokens_out: t.tout,
    cost_usd: t.cost,
    cost_estimated: t.estimated || undefined,
    ms,
    note,
  });
}

export async function callObject<S extends z.ZodType>(
  deps: Deps,
  role: Role,
  args: { schema: S; system: string; prompt: string; lang?: 'en' | 'pt' | null; note?: string },
): Promise<z.infer<S>> {
  deps.ctx.assertBudget();
  const { model, id } = deps.models(role);
  const t0 = Date.now();
  const res = await generateObject({ model, schema: args.schema, system: args.system, prompt: args.prompt, maxRetries: 2 });
  const t = emptyTally();
  addStep(t, deps.prices, id, res.usage, res.providerMetadata as Meta);
  record(deps, role, id, t, Date.now() - t0, args.lang ?? null, args.note);
  return res.object as z.infer<S>;
}

/**
 * Multi-step generateText. Usage is tallied per step, so a tool loop that crosses the spend cap
 * is aborted between steps (and what it spent is still recorded).
 */
export async function callText(
  deps: Deps,
  role: Role,
  args: { system: string; prompt: string; tools?: ToolSet; maxSteps?: number; lang?: 'en' | 'pt' | null; note?: string },
) {
  deps.ctx.assertBudget();
  const { model, id } = deps.models(role);
  const t0 = Date.now();
  const t = emptyTally();
  const before = deps.ctx.spent();
  const abort = new AbortController();
  let capHit = false;
  try {
    const res = await generateText({
      model,
      system: args.system,
      prompt: args.prompt,
      tools: args.tools,
      stopWhen: isStepCount(args.maxSteps ?? 1),
      maxRetries: 2,
      abortSignal: abort.signal,
      onStepEnd: (step) => {
        addStep(t, deps.prices, id, step.usage, step.providerMetadata as Meta);
        if (before + t.cost > deps.ctx.capUsd) {
          capHit = true;
          abort.abort();
        }
      },
    });
    record(deps, role, id, t, Date.now() - t0, args.lang ?? null, args.note);
    return res;
  } catch (e) {
    if (capHit) {
      try {
        record(deps, role, id, t, Date.now() - t0, args.lang ?? null, `${args.note ?? ''} (aborted: spend cap)`.trim());
      } catch {
        /* recordStep itself throws SpendCapExceeded; we throw a fresh one below */
      }
      throw new SpendCapExceeded(before + t.cost, deps.ctx.capUsd);
    }
    if (t.tin || t.tout) record(deps, role, id, t, Date.now() - t0, args.lang ?? null, `${args.note ?? ''} (failed)`.trim());
    throw e;
  }
}
