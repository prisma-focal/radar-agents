import { describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV4 } from 'ai/test';
import { assertSecretaryEnv, authGuard, isAuthorized, secretaryStore } from '../src/secretary/permissions.ts';
import { execute, PendingActions, validate } from '../src/secretary/actions.ts';
import { buildTools, chat, DailyBudget } from '../src/secretary/agent.ts';
import { deliverNotifications, handleDecisionMessage, handleDecisionsCommand } from '../src/secretary/bot.ts';
import { textResult } from '../src/llm/fixtures.ts';
import { notify } from '../src/records.ts';
import { P, type TopicsFile } from '../src/state.ts';
import { Store } from '../src/util/store.ts';
import { tmpDir } from './helpers.ts';

const CHAT = 123456789;

function seed() {
  const root = tmpDir();
  const topics: TopicsFile = {
    next_id: 6,
    topics: [1, 2, 3, 4, 5].map((n) => ({ id: `t${n}`, title: `Topic ${n}`, angle: 'a', why: 'w', urls: [], tag: 'news' as const, status: 'pending' as const, order: n, created: '2026-11-30T11:00:00Z' })),
  };
  new Store(root).writeJson(P.topics, topics);
  return { root, store: secretaryStore(root) };
}

describe('secretary: who it answers', () => {
  it('answers only the configured chat, and never bots', () => {
    expect(isAuthorized({ chat: { id: CHAT }, from: { id: CHAT } }, CHAT)).toBe(true);
    expect(isAuthorized({ chat: { id: 999 }, from: { id: 999 } }, CHAT)).toBe(false);
    expect(isAuthorized({ chat: { id: CHAT }, from: { id: 1, is_bot: true } }, CHAT)).toBe(false);
    expect(isAuthorized({}, CHAT)).toBe(false);
  });

  it('the middleware drops strangers silently (next() never runs)', async () => {
    const next = vi.fn(async () => {});
    const rejected = vi.fn();
    const guard = authGuard(CHAT, rejected);
    await guard({ chat: { id: 42 }, from: { id: 42 } }, next);
    expect(next).not.toHaveBeenCalled();
    expect(rejected).toHaveBeenCalledOnce();
    await guard({ chat: { id: CHAT }, from: { id: CHAT } }, next);
    expect(next).toHaveBeenCalledOnce();
  });
});

describe('secretary: what it may hold and write', () => {
  it('refuses to start with the publisher or radar-agents write token', () => {
    const base = { TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHAT_ID: String(CHAT) };
    expect(() => assertSecretaryEnv(base)).not.toThrow();
    expect(() => assertSecretaryEnv({ ...base, PUBLISHER_GITHUB_TOKEN: 'ghp_x' })).toThrow(/must not hold write tokens/);
    expect(() => assertSecretaryEnv({ ...base, RADAR_AGENTS_GITHUB_TOKEN: 'ghp_x' })).toThrow(/must not hold write tokens/);
    expect(() => assertSecretaryEnv({ ...base, TELEGRAM_CHAT_ID: 'me' })).toThrow(/numeric/);
  });

  it('writes only topics, decisions and control files', () => {
    const { store } = seed();
    for (const ok of [P.topics, P.paused, P.runRequest('draft'), P.secretaryCursor]) expect(() => store.writeJson(ok, {})).not.toThrow();
    expect(() => store.appendJsonl(P.decisions, {})).not.toThrow();
    for (const bad of [P.ledger, P.candidates, P.run('2026-w49'), P.notifications, P.interventions, 'drafts/x/drafts.json', '../escape.json', 'control/../ledger.json']) {
      expect(() => store.writeJson(bad, {}), bad).toThrow();
    }
  });
});

describe('secretary: every write needs a confirm button', () => {
  it('propose_* tools change nothing until execute()', async () => {
    const { store } = seed();
    const pending = new PendingActions();
    const proposed: any[] = [];
    const tools = buildTools({ store, pending, model: new MockLanguageModelV4(), modelId: 'm' }, proposed);
    const r = await tools.propose_approve_topics.execute!({ ids: ['t1', 't3'] }, { toolCallId: 'a', messages: [] } as never);
    expect(r).toMatchObject({ proposed: 'Approve t1, t3' });
    expect(store.readJson<TopicsFile>(P.topics, null as never).topics.every((t) => t.status === 'pending')).toBe(true);
    expect(store.readJsonl(P.decisions)).toEqual([]);

    const p = pending.take(proposed[0].id)!;
    execute(store, p.action, 'Nuno');
    const t = store.readJson<TopicsFile>(P.topics, null as never);
    expect(t.topics.filter((x) => x.status === 'approved').map((x) => x.id)).toEqual(['t1', 't3']);
    expect(store.readJsonl<any>(P.decisions)[0]).toMatchObject({ source: 'chat', by: 'Nuno' });
  });

  it('a confirmation works once and expires', () => {
    const pending = new PendingActions();
    const p = pending.propose({ kind: 'resume' }, 'Resume');
    expect(pending.take(p.id)).toBeDefined();
    expect(pending.take(p.id)).toBeUndefined();
    const q = pending.propose({ kind: 'resume' }, 'Resume');
    expect(pending.take(q.id, Date.now() + 31 * 60_000)).toBeUndefined();
  });

  it('rejects unknown ids, unknown stages, and changes to a topic already drafted', () => {
    const { root, store } = seed();
    expect(validate(store, { kind: 'approve', ids: ['t9'] })).toMatch(/unknown/);
    expect(validate(store, { kind: 'rerun', stage: 'publish' as never })).toMatch(/unknown stage/);
    new Store(root).update<TopicsFile>(P.topics, null as never, (t) => {
      t.topics[0].draft_status = 'pr';
      return t;
    });
    expect(validate(store, { kind: 'approve', ids: ['t1'] })).toMatch(/t1 already drafted/);
    expect(validate(store, { kind: 'approve', ids: ['t2'] })).toBeUndefined();
  });

  it('requeues a written topic: approved, at the end, attempt cleared', () => {
    const { root, store } = seed();
    new Store(root).update<TopicsFile>(P.topics, null as never, (t) => {
      Object.assign(t.topics[1], { draft_status: 'pr', attempted: '2026-12-01T10:00:00Z', issue: 1 });
      return t;
    });
    expect(validate(store, { kind: 'requeue', ids: ['t1'] })).toMatch(/already in the queue/);
    expect(validate(store, { kind: 'requeue', ids: ['t2'] })).toBeUndefined();
    execute(store, { kind: 'requeue', ids: ['t2'] }, 'Nuno');
    const t2 = store.readJson<TopicsFile>(P.topics, null as never).topics[1];
    expect(t2).toMatchObject({ status: 'approved', order: 6 });
    expect(t2.draft_status).toBeUndefined();
    expect(t2.attempted).toBeUndefined();
    expect(store.readJsonl<any>(P.decisions).at(-1).decision).toMatch(/Put back in the queue: t2/);
  });

  it('reorders only the open queue', () => {
    const { store } = seed();
    execute(store, { kind: 'reorder', ids: ['t4', 't2'] }, 'Nuno');
    const t = store.readJson<TopicsFile>(P.topics, null as never);
    expect([...t.topics].sort((a, b) => a.order - b.order).map((x) => x.id)).toEqual(['t4', 't2', 't1', 't3', 't5']);
  });

  it('rerun and pause write control files that radar-cron reads', () => {
    const { store } = seed();
    execute(store, { kind: 'rerun', stage: 'draft' }, 'Nuno');
    execute(store, { kind: 'pause', reason: 'holiday' }, 'Nuno');
    expect(store.exists(P.runRequest('draft'))).toBe(true);
    expect(store.readJson<any>(P.paused, null)).toMatchObject({ by: 'Nuno', reason: 'holiday' });
    execute(store, { kind: 'resume' }, 'Nuno');
    expect(store.exists(P.paused)).toBe(false);
  });

  it('a chat turn where the model calls a write tool only yields a proposal', async () => {
    const { store } = seed();
    let call = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () =>
        call++ === 0
          ? ({
              content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'propose_pause', input: JSON.stringify({ reason: 'test' }) }],
              finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
              usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
              warnings: [],
            } as never)
          : textResult('Pause proposed, confirm below.'),
    });
    const res = await chat({ store, pending: new PendingActions(), model, modelId: 'm' }, [], 'pause please', new DailyBudget(1));
    expect(res.proposed.map((p) => p.summary)).toEqual(['Pause the pipeline (test)']);
    expect(store.exists(P.paused)).toBe(false);
  });
});

describe('secretary: decision log and notifications', () => {
  it('"decision: <text>" is logged; /decisions lists and filters', () => {
    const { store } = seed();
    expect(handleDecisionMessage({ store }, 'hello', 'Nuno')).toBeUndefined();
    expect(handleDecisionMessage({ store }, 'decision: no more crypto stories', 'Nuno')).toBe('Logged: no more crypto stories');
    expect(handleDecisionMessage({ store }, 'Decisão: tom mais direto', 'Nuno')).toBeDefined();
    expect(handleDecisionsCommand({ store }, '')).toMatch(/no more crypto stories/);
    expect(handleDecisionsCommand({ store }, 'crypto').split('\n')).toHaveLength(1);
    expect(handleDecisionsCommand({ store }, 'week')).toMatch(/tom mais direto/);
    expect(handleDecisionsCommand({ store }, 'zzz')).toMatch(/No decisions match/);
  });

  it('delivers each notification once, skipping the backlog on first start', async () => {
    const { root, store } = seed();
    const cron = new Store(root);
    notify(cron, 'info', 'old');
    const sent: string[] = [];
    const send = async (t: string) => sent.push(t);
    expect(await deliverNotifications({ store }, send)).toBe(0);
    notify(cron, 'pr_opened', 'PR is open');
    expect(await deliverNotifications({ store }, send)).toBe(1);
    expect(await deliverNotifications({ store }, send)).toBe(0);
    expect(sent).toEqual(['🔀 PR is open']);
  });
});
